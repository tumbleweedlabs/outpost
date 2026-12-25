import Darwin
import FileProvider
import Foundation
import OutpostFileProviderCore

// MARK: - Eviction Errors & Results

public enum DriveEvictionError: Error, Equatable, LocalizedError, Sendable {
  case unsyncedEdits(itemId: String, itemName: String?, markCleared: Bool = false)
  case fileInUse(itemId: String, itemName: String?, markCleared: Bool = false)
  case nonEvictable(itemId: String, itemName: String?, detail: String, markCleared: Bool = false)
  case coveredByAvailableOfflineFolder(itemId: String, ancestorFolderId: String, ancestorFolderPath: String?)
  case corruptedOfflineMarks(String)
  case accountMismatchOfflineMarks(storedAccount: OutpostDriveAccountKey?, requestedAccount: OutpostDriveAccountKey?)
  case itemNotFound(String)
  case evictionFailed(itemId: String, message: String, markCleared: Bool = false)

  public var errorDescription: String? {
    switch self {
    case .unsyncedEdits(_, let itemName, let markCleared):
      let label = itemName ?? "this item"
      let suffix = markCleared ? " Its Available Offline mark was cleared." : ""
      return "Cannot free up space for '\(label)' because it has unsaved Pending Changes. Wait for sync to finish first.\(suffix)"
    case .fileInUse(_, let itemName, let markCleared):
      let label = itemName ?? "this file"
      let suffix = markCleared ? " Its Available Offline mark was cleared." : ""
      return "Cannot free up space for '\(label)' because it is currently open in another app. Close it and try again.\(suffix)"
    case .nonEvictable(_, let itemName, let detail, let markCleared):
      let label = itemName ?? "this item"
      let suffix = markCleared ? " Its Available Offline mark was cleared." : ""
      return "Cannot free up space for '\(label)': \(detail)\(suffix)"
    case .coveredByAvailableOfflineFolder(_, _, let ancestorPath):
      if let ancestorPath, !ancestorPath.isEmpty {
        return "Cannot free up space because parent folder '\(ancestorPath)' is marked Available Offline. Unmark that folder first."
      }
      return "Cannot free up space because a parent folder is marked Available Offline. Unmark that folder first."
    case .corruptedOfflineMarks(let reason):
      return "Refused to free up space because Available Offline marks could not be read safely: \(reason)"
    case .accountMismatchOfflineMarks:
      return "Refused to free up space because stored Available Offline marks belong to a different or unscoped account."
    case .itemNotFound(let query):
      return "Item '\(query)' was not found in Outpost Drive."
    case .evictionFailed(_, let message, let markCleared):
      let suffix = markCleared ? " Its Available Offline mark was cleared." : ""
      return "Failed to free up space: \(message)\(suffix)"
    }
  }
}

public struct DriveEvictionItemFailure: Codable, Equatable, Sendable {
  public let itemId: String
  public let itemName: String?
  public let code: String
  public let message: String

  public enum CodingKeys: String, CodingKey {
    case itemId = "item_id"
    case itemName = "item_name"
    case code
    case message
  }

  public init(itemId: String, itemName: String? = nil, code: String, message: String) {
    self.itemId = itemId
    self.itemName = itemName
    self.code = code
    self.message = message
  }

  public static func from(_ error: DriveEvictionError, fallbackItemId: String, fallbackItemName: String?) -> DriveEvictionItemFailure {
    let code: String
    switch error {
    case .unsyncedEdits:
      code = "unsynced_edits"
    case .fileInUse:
      code = "file_in_use"
    case .nonEvictable:
      code = "non_evictable"
    case .coveredByAvailableOfflineFolder:
      code = "covered_by_available_offline_folder"
    case .corruptedOfflineMarks:
      code = "corrupted_offline_marks"
    case .accountMismatchOfflineMarks:
      code = "account_mismatch_offline_marks"
    case .itemNotFound:
      code = "item_not_found"
    case .evictionFailed:
      code = "eviction_failed"
    }
    return DriveEvictionItemFailure(
      itemId: fallbackItemId,
      itemName: fallbackItemName,
      code: code,
      message: error.localizedDescription
    )
  }
}

public struct DriveFreeUpSpaceItemResult: Codable, Equatable, Sendable {
  public let itemId: String
  public let clearedAvailableOfflineMark: Bool
  public let signaledWorkingSet: Bool
  public let evictedItemIds: [String]
  public let freedBytes: Int64
  public let failures: [DriveEvictionItemFailure]

  public enum CodingKeys: String, CodingKey {
    case itemId = "item_id"
    case clearedAvailableOfflineMark = "cleared_available_offline_mark"
    case signaledWorkingSet = "signaled_working_set"
    case evictedItemIds = "evicted_item_ids"
    case freedBytes = "freed_bytes"
    case failures
  }

  public init(
    itemId: String,
    clearedAvailableOfflineMark: Bool,
    signaledWorkingSet: Bool,
    evictedItemIds: [String],
    freedBytes: Int64,
    failures: [DriveEvictionItemFailure] = []
  ) {
    self.itemId = itemId
    self.clearedAvailableOfflineMark = clearedAvailableOfflineMark
    self.signaledWorkingSet = signaledWorkingSet
    self.evictedItemIds = evictedItemIds
    self.freedBytes = max(0, freedBytes)
    self.failures = failures
  }
}

public struct DriveGlobalFreeUpSpaceResult: Codable, Equatable, Sendable {
  public let evictedItemIds: [String]
  public let freedBytes: Int64
  public let skippedAvailableOfflineItemIds: [String]
  public let failures: [DriveEvictionItemFailure]

  public enum CodingKeys: String, CodingKey {
    case evictedItemIds = "evicted_item_ids"
    case freedBytes = "freed_bytes"
    case skippedAvailableOfflineItemIds = "skipped_available_offline_item_ids"
    case failures
  }

  public init(
    evictedItemIds: [String],
    freedBytes: Int64,
    skippedAvailableOfflineItemIds: [String],
    failures: [DriveEvictionItemFailure]
  ) {
    self.evictedItemIds = evictedItemIds
    self.freedBytes = max(0, freedBytes)
    self.skippedAvailableOfflineItemIds = skippedAvailableOfflineItemIds
    self.failures = failures
  }
}

// MARK: - Durable Available Offline & Free Up Space Service

/// Manages durable `Available Offline` marks (frozen App Group schema) and per-item /
/// global **Free Up Space** eviction via `NSFileProviderManager`.
public final class DriveOfflineAndEvictionService: @unchecked Sendable {
  public let domainController: DriveDomainLifecycleController
  public let client: FileProviderMaterializedAndEvictionClient
  public let availableOfflineMarksStore: AvailableOfflineMarksStore
  public let fileProviderStateStore: FileProviderStateStore
  public let xpcClient: DriveExtensionXPCClient?
  private let clock: @Sendable () -> Date

  public init(
    domainController: DriveDomainLifecycleController,
    client: FileProviderMaterializedAndEvictionClient = SystemFileProviderMaterializedAndEvictionClient(),
    availableOfflineMarksStore: AvailableOfflineMarksStore,
    fileProviderStateStore: FileProviderStateStore,
    xpcClient: DriveExtensionXPCClient? = nil,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.domainController = domainController
    self.client = client
    self.availableOfflineMarksStore = availableOfflineMarksStore
    self.fileProviderStateStore = fileProviderStateStore
    self.xpcClient = xpcClient
    self.clock = clock
  }

  // MARK: - Available Offline Marks

  public func listAvailableOfflineMarks(
    forAccount account: OutpostDriveAccountKey? = nil
  ) -> [AvailableOfflineMark] {
    availableOfflineMarksStore.allMarks(forAccount: account)
  }

  @discardableResult
  public func markAvailableOffline(
    itemId: String,
    itemKind: DriveItemKind,
    itemName: String,
    relativePath: String,
    by actor: DriveActionActor = .app,
    account: OutpostDriveAccountKey? = nil
  ) async throws -> AvailableOfflineMark {
    let now = OutpostISO8601.format(clock())
    let mark = AvailableOfflineMark(
      itemId: itemId,
      itemKind: itemKind,
      itemName: itemName,
      relativePath: relativePath.trimmingCharacters(in: CharacterSet(charactersIn: "/")),
      markedAt: now,
      markedBy: actor
    )
    try availableOfflineMarksStore.setMark(mark, account: account, now: now)
    _ = try? await xpcClient?.notifyControlStateChanged()
    try await domainController.signalWorkingSet()
    return mark
  }

  /// Resolves a Drive-relative or absolute mountpoint path against known Drive items and
  /// marks that file or folder `Available Offline`.
  @discardableResult
  public func markAvailableOffline(
    path: String,
    by actor: DriveActionActor = .cli,
    account: OutpostDriveAccountKey? = nil
  ) async throws -> AvailableOfflineMark {
    guard let resolved = await resolveDriveItem(forPath: path) else {
      throw DriveEvictionError.itemNotFound(path)
    }
    return try await markAvailableOffline(
      itemId: resolved.id,
      itemKind: resolved.isFolder ? .folder : .file,
      itemName: resolved.name,
      relativePath: resolved.path ?? resolved.name,
      by: actor,
      account: account
    )
  }

  // MARK: - Per-Item Free Up Space

  /// Per-item **Free Up Space**:
  /// 1. Validates marks store (fails closed on corruption) and checks for protecting ancestor folders.
  /// 2. Clears the item's `Available Offline` mark (if present).
  /// 3. Notifies the extension and signals `.workingSet` so `contentPolicy` resets.
  /// 4. Calls `evictItem(identifier:)` and maps `unsyncedEdits` / `EBUSY` to user-facing errors.
  @discardableResult
  public func freeUpSpace(
    itemId: String,
    account: OutpostDriveAccountKey? = nil
  ) async throws -> DriveFreeUpSpaceItemResult {
    let existingMarks = try loadMarksStrictly(forAccount: account)
    let cachedItems = DriveItemHierarchyResolver.loadCachedItems(from: fileProviderStateStore)
    let domain = domainController.makeDomain()
    let isKnownFolder = existingMarks[itemId]?.itemKind == .folder || cachedItems[itemId]?.isFolder == true

    // Propagate materialized enumeration errors for folders (M6) so separately marked
    // descendants can never be accidentally evicted when enumeration fails.
    let materialized: [MaterializedItemSummary]
    do {
      materialized = try await client.enumerateMaterializedItems(domain: domain)
    } catch {
      if isKnownFolder {
        throw DriveEvictionError.evictionFailed(
          itemId: itemId,
          message: "Failed to inspect materialized descendants before freeing folder: \(error.localizedDescription)"
        )
      }
      materialized = []
    }
    let materializedById = Dictionary(
      materialized.map { ($0.itemIdentifier, $0) },
      uniquingKeysWith: { first, _ in first }
    )
    let materializedParentById = Dictionary(
      materialized.map { ($0.itemIdentifier, $0.parentItemIdentifier) },
      uniquingKeysWith: { first, _ in first }
    )

    let ancestors = DriveItemHierarchyResolver.ancestorItemIds(
      for: itemId,
      initialParentId: materializedById[itemId]?.parentItemIdentifier,
      materializedParentById: materializedParentById,
      cachedItemsById: cachedItems
    )
    if let protectingAncestor = ancestors.first(where: { existingMarks[$0]?.itemKind == .folder }) {
      throw DriveEvictionError.coveredByAvailableOfflineFolder(
        itemId: itemId,
        ancestorFolderId: protectingAncestor,
        ancestorFolderPath: existingMarks[protectingAncestor]?.relativePath ?? cachedItems[protectingAncestor]?.path
      )
    }

    let itemName = existingMarks[itemId]?.itemName
      ?? materializedById[itemId]?.filename
      ?? cachedItems[itemId]?.name
    let isFolder = isKnownFolder || materializedById[itemId]?.isFolder == true

    let hadMark = existingMarks[itemId] != nil
    if hadMark {
      try availableOfflineMarksStore.removeMark(
        itemId: itemId,
        forAccount: account,
        now: OutpostISO8601.format(clock())
      )
    }

    _ = try? await xpcClient?.notifyControlStateChanged()
    try await domainController.signalWorkingSet()
    if hadMark {
      // Wait deterministically (bounded to 5s, preserving task cancellation) for
      // `fileproviderd` to ingest the cleared `contentPolicy` from `.workingSet`
      // before requesting eviction so macOS does not reject eviction with `.nonEvictable`.
      try await waitForStabilizationBounded(timeoutSeconds: 5.0)
    }

    // Check remaining marks after removing `itemId` so unmarking a parent folder still
    // protects any descendant that was explicitly marked `Available Offline` on its own.
    var remainingMarks = existingMarks
    remainingMarks.removeValue(forKey: itemId)

    if isFolder {
      let descendants = materialized.filter { item in
        guard !item.isFolder else { return false }
        let itemAncestors = DriveItemHierarchyResolver.ancestorItemIds(
          for: item.itemIdentifier,
          initialParentId: item.parentItemIdentifier,
          materializedParentById: materializedParentById,
          cachedItemsById: cachedItems
        )
        return itemAncestors.contains(itemId)
      }
      let hasExplicitMarkedDescendant = descendants.contains { item in
        let itemAncestors = DriveItemHierarchyResolver.ancestorItemIds(
          for: item.itemIdentifier,
          initialParentId: item.parentItemIdentifier,
          materializedParentById: materializedParentById,
          cachedItemsById: cachedItems
        )
        return remainingMarks[item.itemIdentifier] != nil ||
          itemAncestors.contains { remainingMarks[$0]?.itemKind == .folder }
      }

      if hasExplicitMarkedDescendant {
        var evicted: [String] = []
        var freedBytes: Int64 = 0
        var childFailures: [DriveEvictionItemFailure] = []
        for child in descendants {
          let childAncestors = DriveItemHierarchyResolver.ancestorItemIds(
            for: child.itemIdentifier,
            initialParentId: child.parentItemIdentifier,
            materializedParentById: materializedParentById,
            cachedItemsById: cachedItems
          )
          let protected = remainingMarks[child.itemIdentifier] != nil ||
            childAncestors.contains { remainingMarks[$0]?.itemKind == .folder }
          if protected { continue }
          do {
            try await client.evictItem(
              identifier: NSFileProviderItemIdentifier(child.itemIdentifier),
              domain: domain
            )
            evicted.append(child.itemIdentifier)
            freedBytes += child.effectiveBytes
          } catch {
            let mapped = Self.mapEvictionError(
              error,
              itemId: child.itemIdentifier,
              itemName: child.filename,
              markCleared: hadMark
            )
            childFailures.append(
              DriveEvictionItemFailure.from(
                mapped,
                fallbackItemId: child.itemIdentifier,
                fallbackItemName: child.filename
              )
            )
          }
        }
        return DriveFreeUpSpaceItemResult(
          itemId: itemId,
          clearedAvailableOfflineMark: hadMark,
          signaledWorkingSet: true,
          evictedItemIds: evicted,
          freedBytes: freedBytes,
          failures: childFailures
        )
      }
    }

    do {
      try await client.evictItem(
        identifier: NSFileProviderItemIdentifier(itemId),
        domain: domain
      )
    } catch {
      throw Self.mapEvictionError(error, itemId: itemId, itemName: itemName, markCleared: hadMark)
    }

    let freedBytes: Int64
    if isFolder {
      freedBytes = materialized
        .filter { item in
          guard !item.isFolder else { return false }
          let itemAncestors = DriveItemHierarchyResolver.ancestorItemIds(
            for: item.itemIdentifier,
            initialParentId: item.parentItemIdentifier,
            materializedParentById: materializedParentById,
            cachedItemsById: cachedItems
          )
          return itemAncestors.contains(itemId)
        }
        .reduce(0) { $0 + $1.effectiveBytes }
    } else {
      freedBytes = materializedById[itemId]?.effectiveBytes ?? 0
    }

    return DriveFreeUpSpaceItemResult(
      itemId: itemId,
      clearedAvailableOfflineMark: hadMark,
      signaledWorkingSet: true,
      evictedItemIds: [itemId],
      freedBytes: freedBytes
    )
  }

  /// Path-based per-item **Free Up Space** helper for CLI `outpost-drive free-up-space <path>`.
  @discardableResult
  public func freeUpSpace(
    path: String,
    account: OutpostDriveAccountKey? = nil
  ) async throws -> DriveFreeUpSpaceItemResult {
    guard let resolved = await resolveDriveItem(forPath: path) else {
      throw DriveEvictionError.itemNotFound(path)
    }
    return try await freeUpSpace(itemId: resolved.id, account: account)
  }

  // MARK: - Global Free Up Space

  /// Global **Free Up Space**:
  /// Enumerates materialized items via `NSFileProviderManager`, fails closed if the
  /// `Available Offline` marks store is corrupted OR belongs to a different/unscoped account (H5),
  /// re-checks marks before each eviction (L3), skips every item directly or transitively
  /// marked `Available Offline`, and evicts disposable auto-cached items only.
  @discardableResult
  public func freeUpSpaceAll(
    forAccount account: OutpostDriveAccountKey? = nil
  ) async throws -> DriveGlobalFreeUpSpaceResult {
    _ = try loadMarksStrictly(forAccount: account)

    let domain = domainController.makeDomain()
    let materialized = try await client.enumerateMaterializedItems(domain: domain)
    let cachedItems = DriveItemHierarchyResolver.loadCachedItems(from: fileProviderStateStore)
    let materializedParentById = Dictionary(
      materialized.map { ($0.itemIdentifier, $0.parentItemIdentifier) },
      uniquingKeysWith: { first, _ in first }
    )

    var evictedIds: [String] = []
    var freedBytes: Int64 = 0
    var skippedOfflineIds: [String] = []
    var failures: [DriveEvictionItemFailure] = []

    let files = materialized
      .filter { !$0.isFolder }
      .sorted { $0.itemIdentifier < $1.itemIdentifier }

    for file in files {
      // Re-read marks strictly before each eviction (L3) so a concurrent mark is never evicted.
      let liveMarksById = try loadMarksStrictly(forAccount: account)
      let ancestors = DriveItemHierarchyResolver.ancestorItemIds(
        for: file.itemIdentifier,
        initialParentId: file.parentItemIdentifier,
        materializedParentById: materializedParentById,
        cachedItemsById: cachedItems
      )
      let isProtected = liveMarksById[file.itemIdentifier] != nil ||
        ancestors.contains { liveMarksById[$0]?.itemKind == .folder }
      if isProtected {
        skippedOfflineIds.append(file.itemIdentifier)
        continue
      }

      do {
        try await client.evictItem(
          identifier: NSFileProviderItemIdentifier(file.itemIdentifier),
          domain: domain
        )
        evictedIds.append(file.itemIdentifier)
        freedBytes += file.effectiveBytes
      } catch {
        let mapped = Self.mapEvictionError(error, itemId: file.itemIdentifier, itemName: file.filename)
        failures.append(
          DriveEvictionItemFailure.from(
            mapped,
            fallbackItemId: file.itemIdentifier,
            fallbackItemName: file.filename
          )
        )
      }
    }

    return DriveGlobalFreeUpSpaceResult(
      evictedItemIds: evictedIds,
      freedBytes: freedBytes,
      skippedAvailableOfflineItemIds: skippedOfflineIds,
      failures: failures
    )
  }

  /// Loads `Available Offline` marks strictly for eviction: throws `.corruptedOfflineMarks` on
  /// unreadable/unsupported files AND throws `.accountMismatchOfflineMarks` if non-empty marks
  /// were stored under a different or `nil` account when an explicit `account` is requested (H5).
  private func loadMarksStrictly(
    forAccount account: OutpostDriveAccountKey?
  ) throws -> [String: AvailableOfflineMark] {
    let rawDoc: AvailableOfflineMarksDocument?
    do {
      rawDoc = try availableOfflineMarksStore.loadChecked(forAccount: nil)
    } catch {
      throw DriveEvictionError.corruptedOfflineMarks(error.localizedDescription)
    }
    guard let rawDoc else { return [:] }
    if let requested = account, !rawDoc.marks.isEmpty, rawDoc.account != requested {
      throw DriveEvictionError.accountMismatchOfflineMarks(
        storedAccount: rawDoc.account,
        requestedAccount: requested
      )
    }
    return rawDoc.marks
  }

  // MARK: - Error Mapping & Path Resolution

  /// Maps raw `NSFileProviderManager.evictItem(identifier:)` errors (including nested
  /// `underlyingErrors` inside `NSFileProviderError.nonEvictableChildren`) to clear
  /// user-facing `DriveEvictionError` values.
  public static func mapEvictionError(
    _ error: Error,
    itemId: String,
    itemName: String?,
    markCleared: Bool = false
  ) -> DriveEvictionError {
    if let existing = error as? DriveEvictionError {
      return existing
    }
    let flattened = flattenErrors(error)
    for err in flattened {
      let ns = err as NSError
      if ns.domain == NSFileProviderErrorDomain && ns.code == NSFileProviderError.unsyncedEdits.rawValue {
        return .unsyncedEdits(itemId: itemId, itemName: itemName, markCleared: markCleared)
      }
      if ns.domain == NSPOSIXErrorDomain && ns.code == Int(EBUSY) {
        return .fileInUse(itemId: itemId, itemName: itemName, markCleared: markCleared)
      }
    }
    let rootNS = error as NSError
    if rootNS.domain == NSFileProviderErrorDomain &&
        (rootNS.code == NSFileProviderError.nonEvictable.rawValue ||
         rootNS.code == NSFileProviderError.nonEvictableChildren.rawValue) {
      return .nonEvictable(itemId: itemId, itemName: itemName, detail: rootNS.localizedDescription, markCleared: markCleared)
    }
    return .evictionFailed(itemId: itemId, message: error.localizedDescription, markCleared: markCleared)
  }

  private static func flattenErrors(_ root: Error) -> [Error] {
    var result: [Error] = []
    var queue: [Error] = [root]
    var depth = 0
    while !queue.isEmpty && depth < 32 {
      depth += 1
      let current = queue.removeFirst()
      result.append(current)
      let ns = current as NSError
      if let underlying = ns.userInfo[NSUnderlyingErrorKey] as? Error {
        queue.append(underlying)
      }
      if let multiple = ns.userInfo[NSMultipleUnderlyingErrorsKey] as? [Error] {
        queue.append(contentsOf: multiple)
      }
    }
    return result
  }

  private func waitForStabilizationBounded(timeoutSeconds: TimeInterval) async throws {
    try Task.checkCancellation()
    final class StabilizationGate: @unchecked Sendable {
      private let lock = NSLock()
      private var done = false
      func finish(_ body: () -> Void) {
        let shouldRun = lock.withLock { () -> Bool in
          if done { return false }
          done = true
          return true
        }
        if shouldRun { body() }
      }
    }

    let domainCtrl = domainController
    let waitTaskBox = StabilizationTaskBox()
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        let gate = StabilizationGate()
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "com.tumbleweedlabs.outpost.drive.evict-stabilize"))
        timer.schedule(deadline: .now() + max(0.1, timeoutSeconds))
        timer.setEventHandler {
          timer.cancel()
          waitTaskBox.cancel()
          gate.finish { continuation.resume(returning: ()) }
        }
        timer.resume()

        let t = Task {
          do {
            try await domainCtrl.waitForStabilization()
            timer.cancel()
            gate.finish { continuation.resume(returning: ()) }
          } catch is CancellationError {
            timer.cancel()
            gate.finish { continuation.resume(throwing: CancellationError()) }
          } catch {
            // Non-cancellation stabilization errors (e.g., offline) should still allow
            // `evictItem` to run and surface the authoritative File Provider error.
            timer.cancel()
            gate.finish { continuation.resume(returning: ()) }
          }
        }
        waitTaskBox.set(t)
      }
    } onCancel: {
      waitTaskBox.cancel()
    }
  }

  private func resolveDriveItem(forPath rawPath: String) async -> CachedDriveItemRecord? {
    var candidate = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
    if let mountPath = (try? await domainController.mountpointURL())?.path {
      let cleanMount = mountPath.hasSuffix("/") ? String(mountPath.dropLast()) : mountPath
      if candidate.hasPrefix("\(cleanMount)/") {
        candidate = String(candidate.dropFirst(cleanMount.count + 1))
      }
    }
    let trimmed = candidate.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    guard !trimmed.isEmpty else { return nil }

    let cached = DriveItemHierarchyResolver.loadCachedItems(from: fileProviderStateStore)
    if let directById = cached[trimmed] {
      return directById
    }
    for item in cached.values {
      let itemPath = (item.path ?? item.name).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
      if itemPath == trimmed {
        return item
      }
    }
    return nil
  }
}

private final class StabilizationTaskBox: @unchecked Sendable {
  private let lock = NSLock()
  private var task: Task<Void, Never>?
  private var cancelled = false

  func set(_ next: Task<Void, Never>) {
    let shouldCancel = lock.withLock { () -> Bool in
      task = next
      return cancelled
    }
    if shouldCancel { next.cancel() }
  }

  func cancel() {
    let existing = lock.withLock { () -> Task<Void, Never>? in
      cancelled = true
      return task
    }
    existing?.cancel()
  }
}
