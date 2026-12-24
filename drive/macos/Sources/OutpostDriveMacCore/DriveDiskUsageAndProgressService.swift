import Darwin
import FileProvider
import Foundation
import OutpostFileProviderCore
import UniformTypeIdentifiers

// MARK: - Materialized / Pending / Progress Models

/// OS-truth materialized item reported by `NSFileProviderManager.enumeratorForMaterializedItems()`.
public struct MaterializedItemSummary: Codable, Equatable, Sendable {
  public let itemIdentifier: String
  public let parentItemIdentifier: String
  public let filename: String
  public let isFolder: Bool
  public let documentSizeBytes: Int64
  public let allocatedBytes: Int64?
  public let contentModificationDate: String?

  public enum CodingKeys: String, CodingKey {
    case itemIdentifier = "item_identifier"
    case parentItemIdentifier = "parent_item_identifier"
    case filename
    case isFolder = "is_folder"
    case documentSizeBytes = "document_size_bytes"
    case allocatedBytes = "allocated_bytes"
    case contentModificationDate = "content_modification_date"
  }

  public init(
    itemIdentifier: String,
    parentItemIdentifier: String = NSFileProviderItemIdentifier.rootContainer.rawValue,
    filename: String,
    isFolder: Bool = false,
    documentSizeBytes: Int64 = 0,
    allocatedBytes: Int64? = nil,
    contentModificationDate: String? = nil
  ) {
    self.itemIdentifier = itemIdentifier
    self.parentItemIdentifier = parentItemIdentifier
    self.filename = filename
    self.isFolder = isFolder
    self.documentSizeBytes = max(0, documentSizeBytes)
    self.allocatedBytes = allocatedBytes.map { max(0, $0) }
    self.contentModificationDate = contentModificationDate
  }

  /// Effective byte footprint used for disk usage totals (folders contribute 0).
  public var effectiveBytes: Int64 {
    guard !isFolder else { return 0 }
    return allocatedBytes ?? documentSizeBytes
  }
}

/// Pending item hint reported by `NSFileProviderManager.enumeratorForPendingItems()`.
public struct PendingItemSummary: Codable, Equatable, Sendable {
  public let itemIdentifier: String
  public let parentItemIdentifier: String
  public let filename: String
  public let isFolder: Bool
  public let documentSizeBytes: Int64

  public enum CodingKeys: String, CodingKey {
    case itemIdentifier = "item_identifier"
    case parentItemIdentifier = "parent_item_identifier"
    case filename
    case isFolder = "is_folder"
    case documentSizeBytes = "document_size_bytes"
  }

  public init(
    itemIdentifier: String,
    parentItemIdentifier: String = NSFileProviderItemIdentifier.rootContainer.rawValue,
    filename: String,
    isFolder: Bool = false,
    documentSizeBytes: Int64 = 0
  ) {
    self.itemIdentifier = itemIdentifier
    self.parentItemIdentifier = parentItemIdentifier
    self.filename = filename
    self.isFolder = isFolder
    self.documentSizeBytes = max(0, documentSizeBytes)
  }
}

public struct PendingItemsEnumerationResult: Codable, Equatable, Sendable {
  public let items: [PendingItemSummary]
  public let maximumSizeReached: Bool

  public enum CodingKeys: String, CodingKey {
    case items
    case maximumSizeReached = "maximum_size_reached"
  }

  public init(items: [PendingItemSummary] = [], maximumSizeReached: Bool = false) {
    self.items = items
    self.maximumSizeReached = maximumSizeReached
  }
}

public struct DriveTransferDirectionProgress: Codable, Equatable, Sendable {
  public let isActive: Bool
  public let activeFileCount: Int
  public let completedBytes: Int64
  public let totalBytes: Int64
  public let fractionCompleted: Double

  public enum CodingKeys: String, CodingKey {
    case isActive = "is_active"
    case activeFileCount = "active_file_count"
    case completedBytes = "completed_bytes"
    case totalBytes = "total_bytes"
    case fractionCompleted = "fraction_completed"
  }

  public init(
    isActive: Bool = false,
    activeFileCount: Int = 0,
    completedBytes: Int64 = 0,
    totalBytes: Int64 = 0,
    fractionCompleted: Double = 0
  ) {
    self.isActive = isActive
    self.activeFileCount = max(0, activeFileCount)
    self.completedBytes = max(0, completedBytes)
    self.totalBytes = max(0, totalBytes)
    self.fractionCompleted = min(1.0, max(0.0, fractionCompleted))
  }

  public static func from(_ progress: Progress?) -> DriveTransferDirectionProgress {
    guard let progress else {
      return DriveTransferDirectionProgress()
    }
    let total = max(0, progress.totalUnitCount)
    let completed = max(0, min(progress.completedUnitCount, total > 0 ? total : progress.completedUnitCount))
    let fileTotal = progress.fileTotalCount ?? 0
    let fileCompleted = progress.fileCompletedCount ?? 0
    let remainingFiles = max(0, fileTotal - fileCompleted)

    let hasActiveBytes = total > 0 && completed < total
    let hasActiveFiles = fileTotal > 0 && fileCompleted < fileTotal
    let isActive = !progress.isFinished && !progress.isCancelled && (hasActiveBytes || hasActiveFiles)

    let activeCount: Int
    if !isActive {
      activeCount = 0
    } else if remainingFiles > 0 {
      activeCount = remainingFiles
    } else {
      activeCount = 1
    }

    let fraction: Double
    if total > 0 {
      fraction = min(1.0, max(0.0, Double(completed) / Double(total)))
    } else if fileTotal > 0 {
      fraction = min(1.0, max(0.0, Double(fileCompleted) / Double(fileTotal)))
    } else {
      fraction = isActive ? min(1.0, max(0.0, progress.fractionCompleted)) : 0.0
    }

    return DriveTransferDirectionProgress(
      isActive: isActive,
      activeFileCount: activeCount,
      completedBytes: isActive ? completed : 0,
      totalBytes: isActive ? total : 0,
      fractionCompleted: isActive ? fraction : 0
    )
  }
}

/// Combined OS-truth materialized disk usage, pending-item hints, and live transfer progress
/// powering both the Offline Manager UI (Status & Offline tabs) and CLI `cache status`.
public struct DriveCacheStatusSnapshot: Codable, Equatable, Sendable {
  public let capturedAt: String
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
  public let materializedItems: [MaterializedItemSummary]
  public let pendingItems: [PendingItemSummary]
  public let availableOfflineMarksCorrupted: Bool

  public enum CodingKeys: String, CodingKey {
    case capturedAt = "captured_at"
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
    case materializedItems = "materialized_items"
    case pendingItems = "pending_items"
    case availableOfflineMarksCorrupted = "available_offline_marks_corrupted"
  }

  public init(
    capturedAt: String,
    materializedBytes: Int64,
    materializedItemCount: Int,
    availableOfflineBytes: Int64,
    availableOfflineItemCount: Int,
    availableOfflineMarkCount: Int,
    autoCachedBytes: Int64,
    autoCachedItemCount: Int,
    pendingItemsHintCount: Int,
    pendingItemsMaximumSizeReached: Bool = false,
    uploadProgress: DriveTransferDirectionProgress = DriveTransferDirectionProgress(),
    downloadProgress: DriveTransferDirectionProgress = DriveTransferDirectionProgress(),
    transfers: DriveTransferSummary = DriveTransferSummary(),
    materializedItems: [MaterializedItemSummary] = [],
    pendingItems: [PendingItemSummary] = [],
    availableOfflineMarksCorrupted: Bool = false
  ) {
    self.capturedAt = capturedAt
    self.materializedBytes = materializedBytes
    self.materializedItemCount = materializedItemCount
    self.availableOfflineBytes = availableOfflineBytes
    self.availableOfflineItemCount = availableOfflineItemCount
    self.availableOfflineMarkCount = availableOfflineMarkCount
    self.autoCachedBytes = autoCachedBytes
    self.autoCachedItemCount = autoCachedItemCount
    self.pendingItemsHintCount = pendingItemsHintCount
    self.pendingItemsMaximumSizeReached = pendingItemsMaximumSizeReached
    self.uploadProgress = uploadProgress
    self.downloadProgress = downloadProgress
    self.transfers = transfers
    self.materializedItems = materializedItems
    self.pendingItems = pendingItems
    self.availableOfflineMarksCorrupted = availableOfflineMarksCorrupted
  }
}

// MARK: - Injectable Materialized / Progress / Eviction Seam

/// Injectable seam over `NSFileProviderManager`'s materialized set, pending set,
/// `globalProgress(for:)`, and `evictItem(identifier:)` APIs so disk usage, transfer progress,
/// and per-item/global Free Up Space are 100% unit-testable without a live `fileproviderd`.
public protocol FileProviderMaterializedAndEvictionClient: Sendable {
  func enumerateMaterializedItems(domain: NSFileProviderDomain) async throws -> [MaterializedItemSummary]
  func enumeratePendingItems(domain: NSFileProviderDomain) async throws -> PendingItemsEnumerationResult
  func globalProgress(
    for kind: Progress.FileOperationKind,
    domain: NSFileProviderDomain
  ) throws -> Progress?
  func evictItem(
    identifier: NSFileProviderItemIdentifier,
    domain: NSFileProviderDomain
  ) async throws
}

/// Production `NSFileProviderManager`-backed materialized/pending/progress/eviction client.
public final class SystemFileProviderMaterializedAndEvictionClient: FileProviderMaterializedAndEvictionClient, @unchecked Sendable {
  public init() {}

  public func enumerateMaterializedItems(domain: NSFileProviderDomain) async throws -> [MaterializedItemSummary] {
    domain.supportsSyncingTrash = false
    guard let manager = NSFileProviderManager(for: domain) else {
      throw DriveDomainLifecycleError.managerUnavailable(domainIdentifier: domain.identifier.rawValue)
    }
    let enumerator = manager.enumeratorForMaterializedItems()
    let rawItems = try await MaterializedSetCollector.collect(using: enumerator)
    // On macOS, `enumeratorForMaterializedItems()` often omits `documentSize` on internal
    // `FPItem`s. Enrich non-folder items with bounded concurrency (max 8 in flight) via
    // `getUserVisibleURL(for:)` + metadata-only `lstat` so `allocatedBytes` reflects real
    // APFS `st_blocks * 512` without sequential latency or triggering downloads.
    let managerBox = UncheckedSendableFileProviderManagerBox(manager: manager)
    let maxConcurrency = 8
    var enriched = rawItems
    await withTaskGroup(of: (Int, MaterializedItemSummary).self) { group in
      var nextIndex = 0
      func enqueueNext() {
        while nextIndex < rawItems.count {
          let idx = nextIndex
          nextIndex += 1
          let item = rawItems[idx]
          if item.isFolder || (item.allocatedBytes != nil && item.documentSizeBytes > 0) {
            continue
          }
          group.addTask {
            let updated = await Self.enrichMaterializedItem(item, managerBox: managerBox)
            return (idx, updated)
          }
          return
        }
      }

      for _ in 0..<maxConcurrency {
        enqueueNext()
      }
      for await (idx, updated) in group {
        enriched[idx] = updated
        enqueueNext()
      }
    }
    return enriched
  }

  private struct UncheckedSendableFileProviderManagerBox: @unchecked Sendable {
    let manager: NSFileProviderManager
  }

  private static func enrichMaterializedItem(
    _ item: MaterializedItemSummary,
    managerBox: UncheckedSendableFileProviderManagerBox
  ) async -> MaterializedItemSummary {
    var docSize = item.documentSizeBytes
    var allocBytes = item.allocatedBytes
    if let url = try? await managerBox.manager.getUserVisibleURL(for: NSFileProviderItemIdentifier(item.itemIdentifier)) {
      let scoped = url.startAccessingSecurityScopedResource()
      defer {
        if scoped {
          url.stopAccessingSecurityScopedResource()
        }
      }
      var st = Darwin.stat()
      let ok = url.withUnsafeFileSystemRepresentation { ptr -> Bool in
        guard let ptr else { return false }
        return Darwin.lstat(ptr, &st) == 0
      }
      if ok {
        let logicalSize = max(0, Int64(st.st_size))
        let diskAllocated = max(0, Int64(st.st_blocks) * 512)
        if docSize == 0 && logicalSize > 0 {
          docSize = logicalSize
        }
        if diskAllocated > 0 {
          allocBytes = diskAllocated
        }
      }
    }
    return MaterializedItemSummary(
      itemIdentifier: item.itemIdentifier,
      parentItemIdentifier: item.parentItemIdentifier,
      filename: item.filename,
      isFolder: item.isFolder,
      documentSizeBytes: docSize,
      allocatedBytes: allocBytes,
      contentModificationDate: item.contentModificationDate
    )
  }

  public func enumeratePendingItems(domain: NSFileProviderDomain) async throws -> PendingItemsEnumerationResult {
    domain.supportsSyncingTrash = false
    guard let manager = NSFileProviderManager(for: domain) else {
      throw DriveDomainLifecycleError.managerUnavailable(domainIdentifier: domain.identifier.rawValue)
    }
    let enumerator = manager.enumeratorForPendingItems()
    return try await PendingSetCollector.collect(using: enumerator)
  }

  public func globalProgress(
    for kind: Progress.FileOperationKind,
    domain: NSFileProviderDomain
  ) throws -> Progress? {
    domain.supportsSyncingTrash = false
    guard let manager = NSFileProviderManager(for: domain) else {
      throw DriveDomainLifecycleError.managerUnavailable(domainIdentifier: domain.identifier.rawValue)
    }
    return manager.globalProgress(for: kind)
  }

  public func evictItem(
    identifier: NSFileProviderItemIdentifier,
    domain: NSFileProviderDomain
  ) async throws {
    domain.supportsSyncingTrash = false
    guard let manager = NSFileProviderManager(for: domain) else {
      throw DriveDomainLifecycleError.managerUnavailable(domainIdentifier: domain.identifier.rawValue)
    }
    try await manager.evictItem(identifier: identifier)
  }
}

private final class MaterializedSetCollector: NSObject, NSFileProviderEnumerationObserver, @unchecked Sendable {
  private let lock = NSLock()
  private var items: [MaterializedItemSummary] = []
  private var continuation: CheckedContinuation<NSFileProviderPage?, Error>?

  static func collect(using enumerator: NSFileProviderEnumerator) async throws -> [MaterializedItemSummary] {
    defer { enumerator.invalidate() }
    var page = NSFileProviderPage(Data())
    var all: [MaterializedItemSummary] = []
    while true {
      let collector = MaterializedSetCollector()
      let nextPage: NSFileProviderPage? = try await withCheckedThrowingContinuation { cont in
        collector.continuation = cont
        enumerator.enumerateItems(for: collector, startingAt: page)
      }
      all.append(contentsOf: collector.lock.withLock { collector.items })
      guard let nextPage else {
        return all
      }
      page = nextPage
    }
  }

  func didEnumerate(_ updatedItems: [NSFileProviderItemProtocol]) {
    let mapped = updatedItems.map { item -> MaterializedItemSummary in
      let isFolder: Bool
      if let contentType = item.contentType {
        isFolder = contentType == .folder || contentType.conforms(to: .folder)
      } else {
        isFolder = false
      }
      let size = isFolder ? 0 : (item.documentSize??.int64Value ?? 0)
      let modifiedDate: Date? = item.contentModificationDate ?? nil
      let modifiedAt = modifiedDate.map { OutpostISO8601.format($0) }
      return MaterializedItemSummary(
        itemIdentifier: item.itemIdentifier.rawValue,
        parentItemIdentifier: item.parentItemIdentifier.rawValue,
        filename: item.filename,
        isFolder: isFolder,
        documentSizeBytes: size,
        allocatedBytes: nil,
        contentModificationDate: modifiedAt
      )
    }
    lock.withLock {
      items.append(contentsOf: mapped)
    }
  }

  func finishEnumerating(upTo nextPage: NSFileProviderPage?) {
    let cont = lock.withLock { () -> CheckedContinuation<NSFileProviderPage?, Error>? in
      let c = continuation
      continuation = nil
      return c
    }
    cont?.resume(returning: nextPage)
  }

  func finishEnumeratingWithError(_ error: Error) {
    let cont = lock.withLock { () -> CheckedContinuation<NSFileProviderPage?, Error>? in
      let c = continuation
      continuation = nil
      return c
    }
    cont?.resume(throwing: error)
  }
}

private final class PendingSetCollector: NSObject, NSFileProviderEnumerationObserver, @unchecked Sendable {
  private let lock = NSLock()
  private var items: [PendingItemSummary] = []
  private var continuation: CheckedContinuation<NSFileProviderPage?, Error>?

  static func collect(using enumerator: NSFileProviderPendingSetEnumerator) async throws -> PendingItemsEnumerationResult {
    defer { enumerator.invalidate() }
    var page = NSFileProviderPage(Data())
    var all: [PendingItemSummary] = []
    while true {
      let collector = PendingSetCollector()
      let nextPage: NSFileProviderPage? = try await withCheckedThrowingContinuation { cont in
        collector.continuation = cont
        enumerator.enumerateItems(for: collector, startingAt: page)
      }
      all.append(contentsOf: collector.lock.withLock { collector.items })
      guard let nextPage else {
        // Read `isMaximumSizeReached` BEFORE `defer` invalidates the enumerator (N3).
        return PendingItemsEnumerationResult(
          items: all,
          maximumSizeReached: enumerator.isMaximumSizeReached
        )
      }
      page = nextPage
    }
  }

  func didEnumerate(_ updatedItems: [NSFileProviderItemProtocol]) {
    let mapped = updatedItems.map { item -> PendingItemSummary in
      let isFolder: Bool
      if let contentType = item.contentType {
        isFolder = contentType == .folder || contentType.conforms(to: .folder)
      } else {
        isFolder = false
      }
      let size = isFolder ? 0 : (item.documentSize??.int64Value ?? 0)
      return PendingItemSummary(
        itemIdentifier: item.itemIdentifier.rawValue,
        parentItemIdentifier: item.parentItemIdentifier.rawValue,
        filename: item.filename,
        isFolder: isFolder,
        documentSizeBytes: size
      )
    }
    lock.withLock {
      items.append(contentsOf: mapped)
    }
  }

  func finishEnumerating(upTo nextPage: NSFileProviderPage?) {
    let cont = lock.withLock { () -> CheckedContinuation<NSFileProviderPage?, Error>? in
      let c = continuation
      continuation = nil
      return c
    }
    cont?.resume(returning: nextPage)
  }

  func finishEnumeratingWithError(_ error: Error) {
    let cont = lock.withLock { () -> CheckedContinuation<NSFileProviderPage?, Error>? in
      let c = continuation
      continuation = nil
      return c
    }
    cont?.resume(throwing: error)
  }
}

// MARK: - Ancestor Resolution Helper (Shared with Eviction)

enum DriveItemHierarchyResolver {
  static func loadCachedItems(from stateStore: FileProviderStateStore) -> [String: CachedDriveItemRecord] {
    guard let data = try? Data(contentsOf: stateStore.itemCacheFileURL),
          let decoded = try? JSONDecoder().decode([String: CachedDriveItemRecord].self, from: data) else {
      return [:]
    }
    return decoded
  }

  /// Resolves the ordered list of ancestor folder item IDs (nearest parent first, excluding root)
  /// using both live materialized items and `FileProviderStateStore`'s cached item graph,
  /// guarding against cycles.
  static func ancestorItemIds(
    for itemId: String,
    initialParentId: String?,
    materializedParentById: [String: String],
    cachedItemsById: [String: CachedDriveItemRecord]
  ) -> [String] {
    var ancestors: [String] = []
    var visited = Set<String>([itemId])
    var currentParent = normalizeParentId(initialParentId) ?? normalizeParentId(cachedItemsById[itemId]?.parentId)

    while let parentId = currentParent {
      guard visited.insert(parentId).inserted else {
        break
      }
      ancestors.append(parentId)
      let nextFromMaterialized = normalizeParentId(materializedParentById[parentId])
      let nextFromCache = normalizeParentId(cachedItemsById[parentId]?.parentId)
      currentParent = nextFromMaterialized ?? nextFromCache
    }
    return ancestors
  }

  static func normalizeParentId(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
          !trimmed.isEmpty,
          trimmed != NSFileProviderItemIdentifier.rootContainer.rawValue,
          trimmed != FileProviderConstants.rootIdentifier else {
      return nil
    }
    return trimmed
  }
}

// MARK: - Disk Usage & Transfer Progress Service

/// Aggregates OS-truth materialized disk usage, pending-item hints, and live upload/download
/// `Progress` via `NSFileProviderManager`, powering the Offline Manager UI and CLI `cache status`.
public final class DriveDiskUsageAndProgressService: @unchecked Sendable {
  public let domainController: DriveDomainLifecycleController
  public let client: FileProviderMaterializedAndEvictionClient
  public let availableOfflineMarksStore: AvailableOfflineMarksStore
  public let fileProviderStateStore: FileProviderStateStore
  public let notificationCenter: NotificationCenter
  private let clock: @Sendable () -> Date

  public init(
    domainController: DriveDomainLifecycleController,
    client: FileProviderMaterializedAndEvictionClient = SystemFileProviderMaterializedAndEvictionClient(),
    availableOfflineMarksStore: AvailableOfflineMarksStore,
    fileProviderStateStore: FileProviderStateStore,
    notificationCenter: NotificationCenter = .default,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.domainController = domainController
    self.client = client
    self.availableOfflineMarksStore = availableOfflineMarksStore
    self.fileProviderStateStore = fileProviderStateStore
    self.notificationCenter = notificationCenter
    self.clock = clock
  }

  /// Captures a fresh OS-truth snapshot of materialized disk usage, `Available Offline` vs
  /// auto-cached breakdown, pending-item hints, and live upload/download transfer progress.
  public func snapshot(
    forAccount account: OutpostDriveAccountKey? = nil
  ) async throws -> DriveCacheStatusSnapshot {
    let domain = domainController.makeDomain()
    let materialized = try await client.enumerateMaterializedItems(domain: domain)
    let pendingResult = (try? await client.enumeratePendingItems(domain: domain)) ?? PendingItemsEnumerationResult()
    let uploadProg = try? client.globalProgress(for: .uploading, domain: domain)
    let downloadProg = try? client.globalProgress(for: .downloading, domain: domain)

    let uploadState = DriveTransferDirectionProgress.from(uploadProg)
    let downloadState = DriveTransferDirectionProgress.from(downloadProg)
    let transfers = DriveTransferSummary(
      activeUploads: uploadState.activeFileCount,
      activeDownloads: downloadState.activeFileCount,
      completedBytes: uploadState.completedBytes + downloadState.completedBytes,
      totalBytes: uploadState.totalBytes + downloadState.totalBytes
    )

    var marksById: [String: AvailableOfflineMark] = [:]
    var marksCorrupted = false
    switch availableOfflineMarksStore.readStatus() {
    case .missing:
      marksById = [:]
    case .present(let doc):
      if account == nil || doc.account == account {
        marksById = doc.marks
      }
    case .corrupted:
      marksCorrupted = true
    }

    let cachedItems = DriveItemHierarchyResolver.loadCachedItems(from: fileProviderStateStore)
    let materializedParentById = Dictionary(
      materialized.map { ($0.itemIdentifier, $0.parentItemIdentifier) },
      uniquingKeysWith: { first, _ in first }
    )

    var materializedBytes: Int64 = 0
    var materializedFileCount = 0
    var availableOfflineBytes: Int64 = 0
    var availableOfflineItemCount = 0
    var autoCachedBytes: Int64 = 0
    var autoCachedItemCount = 0

    for item in materialized where !item.isFolder {
      let bytes = item.effectiveBytes
      materializedBytes += bytes
      materializedFileCount += 1

      let ancestors = DriveItemHierarchyResolver.ancestorItemIds(
        for: item.itemIdentifier,
        initialParentId: item.parentItemIdentifier,
        materializedParentById: materializedParentById,
        cachedItemsById: cachedItems
      )
      let covered = marksById[item.itemIdentifier] != nil ||
        ancestors.contains { marksById[$0]?.itemKind == .folder }
      if covered {
        availableOfflineBytes += bytes
        availableOfflineItemCount += 1
      } else {
        autoCachedBytes += bytes
        autoCachedItemCount += 1
      }
    }

    let sortedMaterialized = materialized.sorted {
      if $0.filename != $1.filename { return $0.filename < $1.filename }
      return $0.itemIdentifier < $1.itemIdentifier
    }
    let sortedPending = pendingResult.items.sorted {
      if $0.filename != $1.filename { return $0.filename < $1.filename }
      return $0.itemIdentifier < $1.itemIdentifier
    }

    return DriveCacheStatusSnapshot(
      capturedAt: OutpostISO8601.format(clock()),
      materializedBytes: materializedBytes,
      materializedItemCount: materializedFileCount,
      availableOfflineBytes: availableOfflineBytes,
      availableOfflineItemCount: availableOfflineItemCount,
      availableOfflineMarkCount: marksById.count,
      autoCachedBytes: autoCachedBytes,
      autoCachedItemCount: autoCachedItemCount,
      pendingItemsHintCount: sortedPending.count,
      pendingItemsMaximumSizeReached: pendingResult.maximumSizeReached,
      uploadProgress: uploadState,
      downloadProgress: downloadState,
      transfers: transfers,
      materializedItems: sortedMaterialized,
      pendingItems: sortedPending,
      availableOfflineMarksCorrupted: marksCorrupted
    )
  }

  /// Event-driven stream of `DriveCacheStatusSnapshot` updates reacting to:
  /// - `NSFileProviderMaterializedSetDidChange` (re-enumerates materialized/pending sets & attaches KVO)
  /// - `NSFileProviderPendingSetDidChange` (re-enumerates materialized/pending sets & attaches KVO)
  /// - Live KVO updates on `globalProgress(for: .uploading)` and `.downloading` (updates transfer
  ///   fields ONLY without re-enumerating materialized or pending items)
  ///
  /// Uses zero polling and zero `sleep` waits; bursts are coalesced in order so an older
  /// snapshot can never overwrite a newer one.
  public func watchChanges(
    forAccount account: OutpostDriveAccountKey? = nil
  ) -> AsyncStream<DriveCacheStatusSnapshot> {
    AsyncStream { continuation in
      let state = CacheWatchState()

      var triggerCont: AsyncStream<CacheWatchTrigger>.Continuation?
      let triggerStream = AsyncStream<CacheWatchTrigger>(bufferingPolicy: .bufferingNewest(2)) { cont in
        triggerCont = cont
      }

      let attachProgressKVOIfNeeded: @Sendable () -> Void = { [weak self] in
        guard let self else { return }
        let domain = self.domainController.makeDomain()
        let up = try? self.client.globalProgress(for: .uploading, domain: domain)
        let down = try? self.client.globalProgress(for: .downloading, domain: domain)
        state.attachProgressObserversIfChanged(upload: up, download: down) {
          state.notifyProgressChange()
        }
      }

      let consumer = Task { [weak self] in
        // Per Apple's `NSFileProviderManager.h`, materialized/pending set notifications begin
        // posting only after `NSFileProviderManager.domains()` has been queried once.
        _ = try? await self?.domainController.inspectDomainStatus()
        attachProgressKVOIfNeeded()
        for await trigger in triggerStream {
          guard let self, !Task.isCancelled else { break }
          let nextSnap: DriveCacheStatusSnapshot?
          switch trigger {
          case .fullRefresh:
            attachProgressKVOIfNeeded()
            nextSnap = try? await self.snapshot(forAccount: account)
          case .progressOnly:
            if let base = state.latestDeliveredSnapshot() {
              let domain = self.domainController.makeDomain()
              let uploadState = DriveTransferDirectionProgress.from(
                try? self.client.globalProgress(for: .uploading, domain: domain)
              )
              let downloadState = DriveTransferDirectionProgress.from(
                try? self.client.globalProgress(for: .downloading, domain: domain)
              )
              let transfers = DriveTransferSummary(
                activeUploads: uploadState.activeFileCount,
                activeDownloads: downloadState.activeFileCount,
                completedBytes: uploadState.completedBytes + downloadState.completedBytes,
                totalBytes: uploadState.totalBytes + downloadState.totalBytes
              )
              nextSnap = DriveCacheStatusSnapshot(
                capturedAt: OutpostISO8601.format(self.clock()),
                materializedBytes: base.materializedBytes,
                materializedItemCount: base.materializedItemCount,
                availableOfflineBytes: base.availableOfflineBytes,
                availableOfflineItemCount: base.availableOfflineItemCount,
                availableOfflineMarkCount: base.availableOfflineMarkCount,
                autoCachedBytes: base.autoCachedBytes,
                autoCachedItemCount: base.autoCachedItemCount,
                pendingItemsHintCount: base.pendingItemsHintCount,
                pendingItemsMaximumSizeReached: base.pendingItemsMaximumSizeReached,
                uploadProgress: uploadState,
                downloadProgress: downloadState,
                transfers: transfers,
                materializedItems: base.materializedItems,
                pendingItems: base.pendingItems,
                availableOfflineMarksCorrupted: base.availableOfflineMarksCorrupted
              )
            } else {
              attachProgressKVOIfNeeded()
              nextSnap = try? await self.snapshot(forAccount: account)
            }
          }
          if let snap = nextSnap, state.acceptIfChanged(snap) {
            continuation.yield(snap)
          }
        }
      }

      if let triggerCont {
        state.setConsumer(triggerCont, task: consumer)
      }

      let center = self.notificationCenter
      let matToken = center.addObserver(
        forName: .fileProviderMaterializedSetDidChange,
        object: nil,
        queue: nil
      ) { _ in
        state.notifyFullRefresh()
      }
      let pendToken = center.addObserver(
        forName: .fileProviderPendingSetDidChange,
        object: nil,
        queue: nil
      ) { _ in
        state.notifyFullRefresh()
      }
      state.addNotificationTokens([matToken, pendToken], center: center)

      attachProgressKVOIfNeeded()
      // Emit initial snapshot immediately.
      state.notifyFullRefresh()

      continuation.onTermination = { _ in
        state.stopAll()
      }
    }
  }
}

private enum CacheWatchTrigger: Sendable {
  case fullRefresh
  case progressOnly
}

private final class CacheWatchState: @unchecked Sendable {
  private let lock = NSLock()
  private var lastDelivered: DriveCacheStatusSnapshot?
  private var triggerContinuation: AsyncStream<CacheWatchTrigger>.Continuation?
  private var consumerTask: Task<Void, Never>?
  private var notificationTokens: [NSObjectProtocol] = []
  private var notificationCenter: NotificationCenter?
  private var observedUploadId: ObjectIdentifier?
  private var observedDownloadId: ObjectIdentifier?
  private var kvoObservations: [NSKeyValueObservation] = []

  func setConsumer(_ cont: AsyncStream<CacheWatchTrigger>.Continuation, task: Task<Void, Never>) {
    lock.withLock {
      triggerContinuation = cont
      consumerTask = task
    }
  }

  func addNotificationTokens(_ tokens: [NSObjectProtocol], center: NotificationCenter) {
    lock.withLock {
      notificationTokens.append(contentsOf: tokens)
      notificationCenter = center
    }
  }

  func attachProgressObserversIfChanged(
    upload: Progress?,
    download: Progress?,
    onChange: @escaping @Sendable () -> Void
  ) {
    let upId = upload.map { ObjectIdentifier($0) }
    let downId = download.map { ObjectIdentifier($0) }
    let oldObservations: [NSKeyValueObservation] = lock.withLock {
      if observedUploadId == upId && observedDownloadId == downId {
        return []
      }
      let old = kvoObservations
      kvoObservations.removeAll()
      observedUploadId = upId
      observedDownloadId = downId
      for progress in [upload, download].compactMap({ $0 }) {
        kvoObservations.append(contentsOf: [
          progress.observe(\.completedUnitCount, options: [.new]) { _, _ in onChange() },
          progress.observe(\.totalUnitCount, options: [.new]) { _, _ in onChange() },
          progress.observe(\.fractionCompleted, options: [.new]) { _, _ in onChange() },
          progress.observe(\.isFinished, options: [.new]) { _, _ in onChange() },
          progress.observe(\.isCancelled, options: [.new]) { _, _ in onChange() },
        ])
      }
      return old
    }
    for obs in oldObservations {
      obs.invalidate()
    }
  }

  func notifyFullRefresh() {
    let cont = lock.withLock { triggerContinuation }
    cont?.yield(.fullRefresh)
  }

  func notifyProgressChange() {
    let cont = lock.withLock { triggerContinuation }
    cont?.yield(.progressOnly)
  }

  func latestDeliveredSnapshot() -> DriveCacheStatusSnapshot? {
    lock.withLock { lastDelivered }
  }

  func acceptIfChanged(_ snapshot: DriveCacheStatusSnapshot) -> Bool {
    lock.withLock {
      if let prev = lastDelivered,
         prev.materializedBytes == snapshot.materializedBytes &&
         prev.materializedItemCount == snapshot.materializedItemCount &&
         prev.availableOfflineBytes == snapshot.availableOfflineBytes &&
         prev.availableOfflineItemCount == snapshot.availableOfflineItemCount &&
         prev.availableOfflineMarkCount == snapshot.availableOfflineMarkCount &&
         prev.autoCachedBytes == snapshot.autoCachedBytes &&
         prev.autoCachedItemCount == snapshot.autoCachedItemCount &&
         prev.pendingItemsHintCount == snapshot.pendingItemsHintCount &&
         prev.pendingItemsMaximumSizeReached == snapshot.pendingItemsMaximumSizeReached &&
         prev.transfers == snapshot.transfers &&
         prev.uploadProgress == snapshot.uploadProgress &&
         prev.downloadProgress == snapshot.downloadProgress &&
         prev.materializedItems == snapshot.materializedItems &&
         prev.pendingItems == snapshot.pendingItems &&
         prev.availableOfflineMarksCorrupted == snapshot.availableOfflineMarksCorrupted {
        return false
      }
      lastDelivered = snapshot
      return true
    }
  }

  func stopAll() {
    let (cont, task, tokens, center, kvos) = lock.withLock {
      () -> (AsyncStream<CacheWatchTrigger>.Continuation?, Task<Void, Never>?, [NSObjectProtocol], NotificationCenter?, [NSKeyValueObservation]) in
      let c = triggerContinuation
      let t = consumerTask
      let toks = notificationTokens
      let nc = notificationCenter
      let obs = kvoObservations
      triggerContinuation = nil
      consumerTask = nil
      notificationTokens.removeAll()
      notificationCenter = nil
      observedUploadId = nil
      observedDownloadId = nil
      kvoObservations.removeAll()
      return (c, t, toks, nc, obs)
    }
    cont?.finish()
    task?.cancel()
    if let center {
      for token in tokens {
        center.removeObserver(token)
      }
    }
    for obs in kvos {
      obs.invalidate()
    }
  }
}
