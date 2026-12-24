import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import UniformTypeIdentifiers

/// Clean extension hooks allowing #1354 to plug in Finder decorations, `shouldFetchContent`
/// conflict resolution intents, Trash-hold companion-app wake, Copy Share Link custom actions,
/// and closed-app revocation teardown without rewriting the core #1352 adapter.
public struct OutpostDriveAdapterHooks: Sendable {
  public var metadataVersionSuffix: (@Sendable (_ metadata: FileProviderItemMetadata) -> String?)?
  public var shouldFetchContentOnModify: (@Sendable (_ itemId: String) -> Bool)?
  public var onTrashHoldStaged: (@Sendable (_ itemId: String, _ holdId: String?, _ activeShareCount: Int) -> Void)?
  public var onCompatibilityAppTooOld: (@Sendable (_ minProtocolRevision: Int?, _ serverVersion: String?, _ message: String) -> Void)?
  public var onAuthRevoked: (@Sendable (_ action: DriveRevocationAction) -> Void)?
  public var customActionHandler: (@Sendable (
    _ actionIdentifier: NSFileProviderExtensionActionIdentifier,
    _ itemIdentifiers: [NSFileProviderItemIdentifier],
    _ completionHandler: @escaping @Sendable (Error?) -> Void
  ) -> Progress)?

  public init(
    metadataVersionSuffix: (@Sendable (_ metadata: FileProviderItemMetadata) -> String?)? = nil,
    shouldFetchContentOnModify: (@Sendable (_ itemId: String) -> Bool)? = nil,
    onTrashHoldStaged: (@Sendable (_ itemId: String, _ holdId: String?, _ activeShareCount: Int) -> Void)? = nil,
    onCompatibilityAppTooOld: (@Sendable (_ minProtocolRevision: Int?, _ serverVersion: String?, _ message: String) -> Void)? = nil,
    onAuthRevoked: (@Sendable (_ action: DriveRevocationAction) -> Void)? = nil,
    customActionHandler: (@Sendable (
      _ actionIdentifier: NSFileProviderExtensionActionIdentifier,
      _ itemIdentifiers: [NSFileProviderItemIdentifier],
      _ completionHandler: @escaping @Sendable (Error?) -> Void
    ) -> Progress)? = nil
  ) {
    self.metadataVersionSuffix = metadataVersionSuffix
    self.shouldFetchContentOnModify = shouldFetchContentOnModify
    self.onTrashHoldStaged = onTrashHoldStaged
    self.onCompatibilityAppTooOld = onCompatibilityAppTooOld
    self.onAuthRevoked = onAuthRevoked
    self.customActionHandler = customActionHandler
  }
}

/// Adapter-level sync anchor combining the server delta cursor (`seq`) with the local
/// `Available Offline` marks snapshot so toggling a mark without any server change still
/// emits the affected items during `.workingSet` `enumerateChanges`.
///
/// Backwards-compatible with plain `FileProviderSyncAnchor` (`{"seq": N}`) JSON payloads.
public struct OutpostDriveSyncAnchorPayload: Codable, Equatable, Sendable {
  public let seq: Int64
  public let markedItemIds: [String]

  public enum CodingKeys: String, CodingKey {
    case seq
    case markedItemIds = "marked_item_ids"
  }

  public init(seq: Int64, markedItemIds: Set<String> = []) {
    self.seq = max(0, seq)
    self.markedItemIds = markedItemIds.sorted()
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.seq = max(0, try container.decode(Int64.self, forKey: .seq))
    self.markedItemIds = (try container.decodeIfPresent([String].self, forKey: .markedItemIds) ?? []).sorted()
  }

  public func encode() -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    return (try? encoder.encode(self)) ?? FileProviderSyncAnchor(seq: seq).encode()
  }

  public static func decode(_ data: Data) -> OutpostDriveSyncAnchorPayload? {
    if let full = try? JSONDecoder().decode(OutpostDriveSyncAnchorPayload.self, from: data) {
      return full
    }
    if let legacy = FileProviderSyncAnchor.decode(data) {
      return OutpostDriveSyncAnchorPayload(seq: legacy.seq, markedItemIds: [])
    }
    return nil
  }
}

// MARK: - Internal Concurrency & Partial ETag Helpers

private final class SendableBox<T>: @unchecked Sendable {
  let value: T
  init(_ value: T) {
    self.value = value
  }
}

private final class OnceGate: @unchecked Sendable {
  private let lock = NSLock()
  private var completed = false

  var isCompleted: Bool {
    lock.withLock { completed }
  }

  func runOnce(_ body: () -> Void) -> Bool {
    let shouldRun = lock.withLock { () -> Bool in
      if completed { return false }
      completed = true
      return true
    }
    if shouldRun {
      body()
    }
    return shouldRun
  }
}

/// Serializes thumbnail per-item delivery against final completion/cancellation so
/// `perThumbnailCompletionHandler` can never be invoked after `completionHandler`.
private final class ThumbnailDeliveryGate: @unchecked Sendable {
  private let lock = NSLock()
  private var finished = false

  func deliverPerItem(_ body: () -> Void) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard !finished else { return false }
    body()
    return true
  }

  func finish(_ body: () -> Void) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard !finished else { return false }
    finished = true
    body()
    return true
  }
}

/// Tracks active in-flight `Progress` objects so `invalidate()` cancels outstanding work cleanly.
private final class ActiveProgressRegistry: @unchecked Sendable {
  private let lock = NSLock()
  private var entries: [UUID: Progress] = [:]

  @discardableResult
  func register(_ progress: Progress) -> UUID {
    let id = UUID()
    lock.withLock { entries[id] = progress }
    return id
  }

  func unregister(_ id: UUID) {
    _ = lock.withLock { entries.removeValue(forKey: id) }
  }

  func cancelAll() {
    let active = lock.withLock { () -> [Progress] in
      let all = Array(entries.values)
      entries.removeAll()
      return all
    }
    for progress in active {
      progress.cancel()
    }
  }
}

/// Bounded in-memory cache mapping `(itemId, writeETag)` -> HTTP `ETag` (`contentETag`)
/// observed on `/download` responses so subsequent `fetchPartialContents` calls send
/// `If-Range: <contentETag>` without ever misusing `X-Outpost-Write-ETag` as `If-Range`.
private final class PartialContentETagCache: @unchecked Sendable {
  private static let maxEntries = 4096

  private struct Entry {
    let writeETag: String?
    let contentETag: String
  }

  private let lock = NSLock()
  private var entries: [String: Entry] = [:]

  func contentETag(forItemId itemId: String, expectedWriteETag: String?) -> String? {
    lock.withLock {
      guard let entry = entries[itemId] else { return nil }
      if let expectedWriteETag, entry.writeETag != expectedWriteETag {
        return nil
      }
      return entry.contentETag
    }
  }

  func store(itemId: String, writeETag: String?, contentETag: String?) {
    guard let normalized = FileProviderItemMetadata.normalizedStrongETag(contentETag) else {
      return
    }
    lock.withLock {
      if entries.count >= Self.maxEntries, entries[itemId] == nil {
        entries.removeAll(keepingCapacity: true)
      }
      entries[itemId] = Entry(writeETag: writeETag, contentETag: normalized)
    }
  }

  func remove(itemId: String) {
    _ = lock.withLock {
      entries.removeValue(forKey: itemId)
    }
  }
}

// MARK: - Enumerator

public final class OutpostDriveFileProviderEnumerator: NSObject, NSFileProviderEnumerator, @unchecked Sendable {
  private let containerIdentifier: NSFileProviderItemIdentifier
  private let adapter: OutpostDriveReplicatedExtensionAdapter

  init(
    containerIdentifier: NSFileProviderItemIdentifier,
    adapter: OutpostDriveReplicatedExtensionAdapter
  ) {
    self.containerIdentifier = containerIdentifier
    self.adapter = adapter
    super.init()
  }

  public func invalidate() {}

  public func enumerateItems(
    for observer: NSFileProviderEnumerationObserver,
    startingAt page: NSFileProviderPage
  ) {
    let observerBox = SendableBox(observer)
    let pageData = page.rawValue
    let isInitialPage =
      page == NSFileProviderPage.initialPageSortedByDate as NSFileProviderPage
      || page == NSFileProviderPage.initialPageSortedByName as NSFileProviderPage
    let cursor: String? = isInitialPage ? nil : String(data: pageData, encoding: .utf8)
    let parentId = adapter.mapIdentifierToCore(containerIdentifier)

    adapter.enqueueWork { [adapter] in
      if let preflightError = adapter.preflightSyncControlError() {
        observerBox.value.finishEnumeratingWithError(preflightError)
        return
      }
      do {
        // `.drive` mode relies on native macOS `fileproviderd` pending items — never calls iOS `replayPendingSaves`.
        let result = try adapter.service.enumerateItems(parentIdentifier: parentId, cursor: cursor)
        let markedIds = adapter.snapshotMarkedItemIDs()
        let providerItems = result.items.map {
          adapter.makeProviderItem(metadata: $0, markedItemIDs: markedIds)
        }
        if !providerItems.isEmpty {
          observerBox.value.didEnumerate(providerItems)
        }
        if result.hasMore, let nextCursor = result.nextCursor, let data = nextCursor.data(using: .utf8) {
          observerBox.value.finishEnumerating(upTo: NSFileProviderPage(data))
        } else {
          observerBox.value.finishEnumerating(upTo: nil)
        }
      } catch {
        observerBox.value.finishEnumeratingWithError(adapter.translateAndHandleError(error))
      }
    }
  }

  public func enumerateChanges(
    for observer: NSFileProviderChangeObserver,
    from anchor: NSFileProviderSyncAnchor
  ) {
    let observerBox = SendableBox(observer)
    let anchorData = anchor.rawValue

    adapter.enqueueWork { [adapter] in
      if let preflightError = adapter.preflightSyncControlError() {
        observerBox.value.finishEnumeratingWithError(preflightError)
        return
      }
      guard let decodedAnchor = OutpostDriveSyncAnchorPayload.decode(anchorData) else {
        observerBox.value.finishEnumeratingWithError(
          adapter.translateAndHandleError(FileProviderError.syncAnchorExpired)
        )
        return
      }

      do {
        let changes = try adapter.service.enumerateChanges(since: FileProviderSyncAnchor(seq: decodedAnchor.seq))
        let currentMarkedIds = adapter.snapshotMarkedItemIDs()
        let previousMarkedIds = Set(decodedAnchor.markedItemIds)

        var updatedItems: [OutpostDriveFileProviderItem] = changes.updatedItems.map {
          adapter.makeProviderItem(metadata: $0, markedItemIDs: currentMarkedIds)
        }
        var deletedIds = changes.deletedItemIdentifiers

        // Emit locally toggled Available Offline marks (both newly marked and newly unmarked)
        // when the final page of server changes completes so `fileproviderd` picks up updated
        // `contentPolicy` + `metadataVersion` even when zero server changes occurred.
        let nextAnchorMarkedIds: Set<String>
        if !changes.hasMore {
          let alreadyEmitted = Set(changes.updatedItems.map(\.itemIdentifier))
            .union(deletedIds)
          let toggledIds = previousMarkedIds.symmetricDifference(currentMarkedIds).sorted()
          for itemId in toggledIds where !alreadyEmitted.contains(itemId) {
            do {
              let refreshed = try adapter.service.fetchItem(identifier: itemId)
              updatedItems.append(adapter.makeProviderItem(metadata: refreshed, markedItemIDs: currentMarkedIds))
            } catch FileProviderError.noSuchItem {
              deletedIds.append(itemId)
            }
          }
          nextAnchorMarkedIds = currentMarkedIds
        } else {
          // Preserve prior marks snapshot until the final change page so toggled items are not skipped.
          nextAnchorMarkedIds = previousMarkedIds
        }

        if !updatedItems.isEmpty {
          observerBox.value.didUpdate(updatedItems)
        }
        if !deletedIds.isEmpty {
          observerBox.value.didDeleteItems(
            withIdentifiers: deletedIds.map { NSFileProviderItemIdentifier(rawValue: $0) }
          )
        }
        let nextPayload = OutpostDriveSyncAnchorPayload(
          seq: changes.nextAnchor.seq,
          markedItemIds: nextAnchorMarkedIds
        )
        observerBox.value.finishEnumeratingChanges(
          upTo: NSFileProviderSyncAnchor(nextPayload.encode()),
          moreComing: changes.hasMore
        )
      } catch {
        observerBox.value.finishEnumeratingWithError(adapter.translateAndHandleError(error))
      }
    }
  }

  public func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
    let completionBox = SendableBox(completionHandler)
    adapter.enqueueWork { [adapter] in
      if adapter.preflightSyncControlError() != nil {
        completionBox.value(nil)
        return
      }
      do {
        let serverAnchor = try adapter.service.currentSyncAnchor()
        let markedIds = adapter.snapshotMarkedItemIDs()
        let payload = OutpostDriveSyncAnchorPayload(seq: serverAnchor.seq, markedItemIds: markedIds)
        completionBox.value(NSFileProviderSyncAnchor(payload.encode()))
      } catch {
        _ = adapter.translateAndHandleError(error)
        completionBox.value(nil)
      }
    }
  }
}

// MARK: - Replicated Extension Adapter

/// Importable macOS 15+ `NSFileProviderReplicatedExtension` adapter library backing
/// `OutpostDriveFileProvider.appex` while remaining directly unit-testable in `AdapterTests`.
public final class OutpostDriveReplicatedExtensionAdapter: NSObject,
  NSFileProviderReplicatedExtension,
  NSFileProviderPartialContentFetching,
  NSFileProviderThumbnailing,
  NSFileProviderServicing,
  NSFileProviderCustomAction,
  @unchecked Sendable
{
  public static let maxConcurrentOperations = 8
  private static let tempDownloadPrefix = "outpost-download-"
  private static let tempPartialPrefix = "outpost-partial-"

  public let domain: NSFileProviderDomain
  public let config: OutpostDriveMacConfig
  public let service: FileProviderService
  public let contentPolicyResolver: OutpostDriveContentPolicyResolver
  public let controlStateStore: ControlStateStore?
  public let hooks: OutpostDriveAdapterHooks
  public let xpcServiceSource: OutpostDriveExtensionServiceSource

  private let temporaryDirectoryProvider: @Sendable () throws -> URL
  private let clock: @Sendable () -> Date
  private let configurationFailureError: Error?
  private let contentETagCache = PartialContentETagCache()
  private let activeProgresses = ActiveProgressRegistry()
  private let workQueue: OperationQueue

  /// Required `NSFileProviderReplicatedExtension` convenience initializer using production
  /// `.drive` wiring (`StreamingTusFileProviderUploader`, custom PEM CA trust, App Group stores).
  public convenience required init(domain: NSFileProviderDomain) {
    let resolvedConfig = OutpostDriveMacConfig.resolve()
    let built = Self.buildProductionComponents(
      domain: domain,
      config: resolvedConfig,
      bundle: .main,
      layoutOverride: nil,
      userDefaults: .standard,
      xpcHandler: nil,
      hooks: .init()
    )
    self.init(
      validatedDomain: domain,
      config: resolvedConfig,
      service: built.service,
      availableOfflineMarksStore: built.marksStore,
      controlStateStore: built.controlStateStore,
      userDefaults: .standard,
      temporaryDirectoryProvider: built.temporaryDirectoryProvider,
      xpcHandler: built.xpcHandler,
      hooks: .init(),
      clock: { Date() },
      configurationFailureError: built.configurationError,
      sweepStaleTempFilesOnInit: true
    )
  }

  /// Production factory allowing callers (`OutpostDriveFileProviderExtension`, #1354, or tests)
  /// to construct a fully wired `.drive` adapter with optional layout/XPC/hooks overrides.
  public static func makeProductionAdapter(
    domain: NSFileProviderDomain,
    config: OutpostDriveMacConfig = .resolve(),
    bundle: Bundle = .main,
    layoutOverride: OutpostDriveAppGroupLayout? = nil,
    userDefaults: UserDefaults = .standard,
    xpcHandler: (any OutpostDriveExtensionXPCProtocol)? = nil,
    hooks: OutpostDriveAdapterHooks = .init()
  ) -> OutpostDriveReplicatedExtensionAdapter {
    let built = buildProductionComponents(
      domain: domain,
      config: config,
      bundle: bundle,
      layoutOverride: layoutOverride,
      userDefaults: userDefaults,
      xpcHandler: xpcHandler,
      hooks: hooks
    )
    return OutpostDriveReplicatedExtensionAdapter(
      validatedDomain: domain,
      config: config,
      service: built.service,
      availableOfflineMarksStore: built.marksStore,
      controlStateStore: built.controlStateStore,
      userDefaults: userDefaults,
      temporaryDirectoryProvider: built.temporaryDirectoryProvider,
      xpcHandler: built.xpcHandler,
      hooks: hooks,
      clock: { Date() },
      configurationFailureError: built.configurationError,
      sweepStaleTempFilesOnInit: layoutOverride == nil
    )
  }

  /// Injectable initializer enforcing `.drive` mode and rejecting `UnavailableFileProviderUploader`
  /// by construction via `OutpostDriveServiceValidator.validate(_:)`.
  public init(
    domain: NSFileProviderDomain,
    config: OutpostDriveMacConfig = .resolve(),
    service: FileProviderService,
    availableOfflineMarksStore: AvailableOfflineMarksStore? = nil,
    controlStateStore: ControlStateStore? = nil,
    userDefaults: UserDefaults = .standard,
    temporaryDirectoryProvider: (@Sendable () throws -> URL)? = nil,
    xpcHandler: (any OutpostDriveExtensionXPCProtocol)? = nil,
    hooks: OutpostDriveAdapterHooks = .init(),
    clock: @escaping @Sendable () -> Date = { Date() },
    configurationFailureError: Error? = nil
  ) throws {
    try OutpostDriveServiceValidator.validate(service)
    self.domain = domain
    self.config = config
    self.service = service
    self.contentPolicyResolver = OutpostDriveContentPolicyResolver(marksStore: availableOfflineMarksStore)
    self.controlStateStore = controlStateStore
    self.hooks = hooks
    self.clock = clock
    self.configurationFailureError = configurationFailureError
    self.temporaryDirectoryProvider = temporaryDirectoryProvider ?? Self.defaultTemporaryDirectoryProvider(config: config)
    self.xpcServiceSource = OutpostDriveExtensionServiceSource(
      config: config,
      handler: xpcHandler ?? OutpostDriveExtensionScaffoldXPCHandler(config: config)
    )
    let queue = OperationQueue()
    queue.name = "com.tumbleweedlabs.outpost.drive.file-provider.worker"
    queue.qualityOfService = .userInitiated
    queue.maxConcurrentOperationCount = Self.maxConcurrentOperations
    self.workQueue = queue
    super.init()
    OutpostDriveIndexerGuards.configureNonMaterializingProcessNames(in: userDefaults)
    clearCompatibilityPauseIfResolved()
  }

  private init(
    validatedDomain domain: NSFileProviderDomain,
    config: OutpostDriveMacConfig,
    service: FileProviderService,
    availableOfflineMarksStore: AvailableOfflineMarksStore?,
    controlStateStore: ControlStateStore?,
    userDefaults: UserDefaults,
    temporaryDirectoryProvider: @escaping @Sendable () throws -> URL,
    xpcHandler: any OutpostDriveExtensionXPCProtocol,
    hooks: OutpostDriveAdapterHooks,
    clock: @escaping @Sendable () -> Date,
    configurationFailureError: Error?,
    sweepStaleTempFilesOnInit: Bool
  ) {
    precondition(service.profile == .drive, "OutpostDriveReplicatedExtensionAdapter requires .drive profile.")
    precondition(
      !(service.backgroundUploader is UnavailableFileProviderUploader),
      "OutpostDriveReplicatedExtensionAdapter must never select UnavailableFileProviderUploader."
    )
    self.domain = domain
    self.config = config
    self.service = service
    self.contentPolicyResolver = OutpostDriveContentPolicyResolver(marksStore: availableOfflineMarksStore)
    self.controlStateStore = controlStateStore
    self.hooks = hooks
    self.clock = clock
    self.configurationFailureError = configurationFailureError
    self.temporaryDirectoryProvider = temporaryDirectoryProvider
    self.xpcServiceSource = OutpostDriveExtensionServiceSource(config: config, handler: xpcHandler)
    let queue = OperationQueue()
    queue.name = "com.tumbleweedlabs.outpost.drive.file-provider.worker"
    queue.qualityOfService = .userInitiated
    queue.maxConcurrentOperationCount = Self.maxConcurrentOperations
    self.workQueue = queue
    super.init()
    OutpostDriveIndexerGuards.configureNonMaterializingProcessNames(in: userDefaults)
    clearCompatibilityPauseIfResolved()
    if sweepStaleTempFilesOnInit {
      enqueueWork { [weak self] in
        self?.sweepStaleTemporaryFiles()
      }
    }
  }

  /// Cancels all in-flight operations and removes any leftover extension temporary files.
  public func invalidate() {
    activeProgresses.cancelAll()
    workQueue.cancelAllOperations()
  }

  /// Lifts an automatic `.compatibility` pause once the running extension's `protocolRevision`
  /// meets or exceeds the previously recorded `serverMinProtocolRevision`.
  public func clearCompatibilityPauseIfResolved() {
    guard let controlStateStore,
          let doc = controlStateStore.load(),
          doc.pauseState.isPaused,
          doc.pauseState.pausedBy == .compatibility,
          let compat = doc.compatibilityState,
          compat.status == .appTooOld,
          let minRev = compat.serverMinProtocolRevision,
          service.protocolRevision >= minRev else {
      return
    }
    let now = OutpostISO8601.format(clock())
    try? controlStateStore.setCompatibility(nil, now: now)
    try? controlStateStore.setPaused(false, by: .compatibility, reason: nil, now: now)
  }

  /// Cleans up leftover `outpost-download-*` / `outpost-partial-*` temporary files from a
  /// previous crashed extension instance per Apple's `NSFileProviderReplicatedExtension` contract.
  public func sweepStaleTemporaryFiles() {
    guard let dir = try? temporaryDirectoryProvider() else { return }
    let fm = FileManager.default
    guard let contents = try? fm.contentsOfDirectory(
      at: dir,
      includingPropertiesForKeys: nil,
      options: [.skipsSubdirectoryDescendants]
    ) else {
      return
    }
    for url in contents {
      let name = url.lastPathComponent
      if name.hasPrefix(Self.tempDownloadPrefix) || name.hasPrefix(Self.tempPartialPrefix) {
        try? fm.removeItem(at: url)
      }
    }
  }

  // MARK: - NSFileProviderReplicatedExtension

  public func item(
    for identifier: NSFileProviderItemIdentifier,
    request: NSFileProviderRequest,
    completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 1)
    let regId = activeProgresses.register(progress)
    let gate = OnceGate()
    let completionBox = SendableBox(completionHandler)

    let complete: @Sendable (NSFileProviderItem?, Error?) -> Void = { [activeProgresses] item, error in
      activeProgresses.unregister(regId)
      _ = gate.runOnce {
        completionBox.value(item, error)
      }
    }
    progress.cancellationHandler = {
      complete(nil, CocoaError(.userCancelled))
    }

    enqueueWork { [self] in
      if progress.isCancelled || gate.isCompleted {
        complete(nil, CocoaError(.userCancelled))
        return
      }
      if let sentinelErr = rejectSpecialIdentifier(identifier, allowRoot: true) {
        complete(nil, sentinelErr)
        return
      }
      let coreId = mapIdentifierToCore(identifier)
      if let lockErr = preflightLockError() {
        complete(nil, lockErr)
        return
      }
      // While paused, keep `.rootContainer` browsable if signed in without hitting the network.
      if let pauseErr = preflightPauseOrConfigError() {
        if coreId == FileProviderConstants.rootIdentifier {
          if service.authStore.getSignInMarker().signedIn {
            let rootMeta = FileProviderItemMetadata.rootItem(writeEnabled: service.isWriteEnabled())
            progress.completedUnitCount = 1
            complete(makeProviderItem(metadata: rootMeta), nil)
            return
          }
          notifyPendingRevocationIfPresent()
          complete(nil, translateAndHandleError(FileProviderError.notAuthenticated))
          return
        }
        complete(nil, pauseErr)
        return
      }

      do {
        let metadata = try service.fetchItem(identifier: coreId)
        progress.completedUnitCount = 1
        complete(makeProviderItem(metadata: metadata), nil)
      } catch {
        complete(nil, translateAndHandleError(error))
      }
    }
    return progress
  }

  public func fetchContents(
    for itemIdentifier: NSFileProviderItemIdentifier,
    version requestedVersion: NSFileProviderItemVersion?,
    request: NSFileProviderRequest,
    completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 100)
    let regId = activeProgresses.register(progress)
    let gate = OnceGate()
    let completionBox = SendableBox(completionHandler)

    let complete: @Sendable (URL?, NSFileProviderItem?, Error?) -> Void = { [activeProgresses] url, item, error in
      activeProgresses.unregister(regId)
      let delivered = gate.runOnce {
        completionBox.value(url, item, error)
      }
      if !delivered, let url {
        try? FileManager.default.removeItem(at: url)
      }
    }
    progress.cancellationHandler = {
      complete(nil, nil, CocoaError(.userCancelled))
    }

    enqueueWork { [self] in
      if progress.isCancelled || gate.isCompleted {
        complete(nil, nil, CocoaError(.userCancelled))
        return
      }
      if let sentinelErr = rejectSpecialIdentifier(itemIdentifier, allowRoot: false) {
        complete(nil, nil, sentinelErr)
        return
      }
      if let preflightError = preflightSyncControlError() {
        complete(nil, nil, preflightError)
        return
      }
      let coreId = mapIdentifierToCore(itemIdentifier)

      var destinationURL: URL?
      do {
        let tempDir = try resolveTemporaryDirectoryURL()
        let fileURL = tempDir.appendingPathComponent(
          "\(Self.tempDownloadPrefix)\(UUID().uuidString.lowercased())",
          isDirectory: false
        )
        destinationURL = fileURL
        let outcome = try service.fetchContents(
          itemIdentifier: coreId,
          destinationURL: fileURL,
          progress: progress
        )
        if progress.isCancelled || gate.isCompleted {
          try? FileManager.default.removeItem(at: outcome.fileURL)
          complete(nil, nil, CocoaError(.userCancelled))
          return
        }
        if progress.totalUnitCount > 0 {
          progress.completedUnitCount = progress.totalUnitCount
        }
        complete(outcome.fileURL, makeProviderItem(metadata: outcome.item), nil)
      } catch {
        if let destinationURL {
          try? FileManager.default.removeItem(at: destinationURL)
        }
        complete(nil, nil, translateAndHandleError(error))
      }
    }
    return progress
  }

  // MARK: - NSFileProviderPartialContentFetching

  public func fetchPartialContents(
    for itemIdentifier: NSFileProviderItemIdentifier,
    version requestedVersion: NSFileProviderItemVersion,
    request: NSFileProviderRequest,
    minimalRange requestedRange: NSRange,
    aligningTo alignment: Int,
    options: NSFileProviderFetchContentsOptions = [],
    completionHandler: @escaping (URL?, NSFileProviderItem?, NSRange, NSFileProviderMaterializationFlags, Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 100)
    let regId = activeProgresses.register(progress)
    let requestedContentVersion = requestedVersion.contentVersion
    let expectedWriteETag = FileProviderItemMetadata.extractWriteETag(
      fromContentVersion: requestedContentVersion
    )
    let strictVersioning = options.contains(.strictVersioning)
    let gate = OnceGate()
    let completionBox = SendableBox(completionHandler)

    let complete: @Sendable (URL?, NSFileProviderItem?, NSRange, NSFileProviderMaterializationFlags, Error?) -> Void = {
      [activeProgresses] url, item, range, flags, error in
      activeProgresses.unregister(regId)
      let delivered = gate.runOnce {
        completionBox.value(url, item, range, flags, error)
      }
      if !delivered, let url {
        try? FileManager.default.removeItem(at: url)
      }
    }
    progress.cancellationHandler = {
      complete(nil, nil, NSRange(location: 0, length: 0), [], CocoaError(.userCancelled))
    }

    enqueueWork { [self] in
      if progress.isCancelled || gate.isCompleted {
        complete(nil, nil, NSRange(location: 0, length: 0), [], CocoaError(.userCancelled))
        return
      }
      if let sentinelErr = rejectSpecialIdentifier(itemIdentifier, allowRoot: false) {
        complete(nil, nil, NSRange(location: 0, length: 0), [], sentinelErr)
        return
      }
      if let preflightError = preflightSyncControlError() {
        complete(nil, nil, NSRange(location: 0, length: 0), [], preflightError)
        return
      }
      guard requestedRange.location != NSNotFound,
            requestedRange.location >= 0,
            requestedRange.length >= 0,
            !Int64(requestedRange.location).addingReportingOverflow(Int64(requestedRange.length)).overflow else {
        let invalid = NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.cannotSynchronize.rawValue,
          userInfo: [NSLocalizedDescriptionKey: "Invalid partial content range requested."]
        )
        complete(nil, nil, NSRange(location: 0, length: 0), [], invalid)
        return
      }

      let coreId = mapIdentifierToCore(itemIdentifier)
      var destinationURL: URL?
      do {
        let tempDir = try resolveTemporaryDirectoryURL()
        let fileURL = tempDir.appendingPathComponent(
          "\(Self.tempPartialPrefix)\(UUID().uuidString.lowercased())",
          isDirectory: false
        )
        destinationURL = fileURL
        let cachedContentETag = contentETagCache.contentETag(
          forItemId: coreId,
          expectedWriteETag: expectedWriteETag
        )
        let byteRange = FileProviderByteRange(
          location: Int64(requestedRange.location),
          length: Int64(requestedRange.length)
        )
        let outcome = try service.fetchPartialContents(
          itemIdentifier: coreId,
          requestedRange: byteRange,
          minimalRange: byteRange,
          aligningTo: Int64(max(1, alignment)),
          expectedWriteETag: expectedWriteETag,
          ifRangeETag: cachedContentETag,
          strictVersioning: strictVersioning,
          destinationURL: fileURL,
          progress: progress
        )
        if progress.isCancelled || gate.isCompleted {
          try? FileManager.default.removeItem(at: outcome.fileURL)
          complete(nil, nil, NSRange(location: 0, length: 0), [], CocoaError(.userCancelled))
          return
        }
        // Enforce strictVersioning even for fallback `file:size:mtime` versions that carry no write ETag.
        if strictVersioning,
           !requestedContentVersion.isEmpty,
           outcome.item.contentVersion != requestedContentVersion
        {
          contentETagCache.remove(itemId: coreId)
          try? FileManager.default.removeItem(at: outcome.fileURL)
          complete(
            nil,
            nil,
            NSRange(location: 0, length: 0),
            [],
            translateAndHandleError(FileProviderError.versionNoLongerAvailable(currentETag: outcome.writeETag))
          )
          return
        }
        guard let nsLocation = Int(exactly: outcome.retrievedRange.location),
              let nsLength = Int(exactly: outcome.retrievedRange.length),
              !nsLocation.addingReportingOverflow(nsLength).overflow else {
          try? FileManager.default.removeItem(at: outcome.fileURL)
          let overflowErr = NSError(
            domain: NSFileProviderErrorDomain,
            code: NSFileProviderError.cannotSynchronize.rawValue,
            userInfo: [NSLocalizedDescriptionKey: "Partial content byte range exceeds NSRange bounds."]
          )
          complete(nil, nil, NSRange(location: 0, length: 0), [], overflowErr)
          return
        }

        contentETagCache.store(
          itemId: coreId,
          writeETag: outcome.writeETag ?? expectedWriteETag,
          contentETag: outcome.contentETag
        )
        if progress.totalUnitCount > 0 {
          progress.completedUnitCount = progress.totalUnitCount
        }
        let retrieved = NSRange(location: nsLocation, length: nsLength)
        complete(outcome.fileURL, makeProviderItem(metadata: outcome.item), retrieved, [], nil)
      } catch {
        if case FileProviderError.versionNoLongerAvailable = error {
          contentETagCache.remove(itemId: coreId)
        }
        if let destinationURL {
          try? FileManager.default.removeItem(at: destinationURL)
        }
        complete(nil, nil, NSRange(location: 0, length: 0), [], translateAndHandleError(error))
      }
    }
    return progress
  }

  public func createItem(
    basedOn itemTemplate: NSFileProviderItem,
    fields: NSFileProviderItemFields,
    contents url: URL?,
    options: NSFileProviderCreateItemOptions = [],
    request: NSFileProviderRequest,
    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 100)
    let regId = activeProgresses.register(progress)
    let parentIdentifier = itemTemplate.parentItemIdentifier
    let filename = itemTemplate.filename
    let contentType = itemTemplate.contentType
    let symlinkTargetPath = itemTemplate.symlinkTargetPath ?? nil
    let mayAlreadyExist = options.contains(.mayAlreadyExist)
    let pendingLocalFields = OutpostDriveFileTypePolicy.localOnlyPendingFields(from: fields)
    let gate = OnceGate()
    let completionBox = SendableBox(completionHandler)

    // Structurally enforce Apple's data-safety invariant: NEVER return `(nil, ..., nil)`
    // from `createItem`, which tells `fileproviderd` to delete the local source file/folder.
    let complete: @Sendable (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void = {
      [activeProgresses] item, pending, shouldFetch, error in
      activeProgresses.unregister(regId)
      _ = gate.runOnce {
        if item == nil && error == nil {
          let guardError = NSError(
            domain: NSFileProviderErrorDomain,
            code: NSFileProviderError.cannotSynchronize.rawValue,
            userInfo: [NSLocalizedDescriptionKey: "Refused empty createItem response to protect local file."]
          )
          completionBox.value(nil, [], false, guardError)
        } else {
          completionBox.value(item, pending, shouldFetch, error)
        }
      }
    }
    progress.cancellationHandler = {
      complete(nil, [], false, CocoaError(.userCancelled))
    }

    enqueueWork { [self] in
      if progress.isCancelled || gate.isCompleted {
        complete(nil, [], false, CocoaError(.userCancelled))
        return
      }
      if let sentinelErr = rejectSpecialIdentifier(parentIdentifier, allowRoot: true) {
        complete(nil, [], false, sentinelErr)
        return
      }
      if let preflightError = preflightSyncControlError() {
        complete(nil, [], false, preflightError)
        return
      }

      let didAccess = url?.startAccessingSecurityScopedResource() ?? false
      defer {
        if didAccess {
          url?.stopAccessingSecurityScopedResource()
        }
      }

      let classification = OutpostDriveFileTypePolicy.classifyCreateItem(
        filename: filename,
        contentType: contentType,
        symlinkTargetPath: symlinkTargetPath,
        contentsURL: url
      )

      let isFolder: Bool
      switch classification {
      case .excludedFromSync(let reason):
        let excludedError = NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.excludedFromSync.rawValue,
          userInfo: [NSLocalizedDescriptionKey: reason]
        )
        complete(nil, [], false, excludedError)
        return
      case .refusedUnsupportedType(let reason):
        let refusedError = NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.cannotSynchronize.rawValue,
          userInfo: [NSLocalizedDescriptionKey: reason]
        )
        complete(nil, [], false, refusedError)
        return
      case .directory:
        isFolder = true
      case .regularFile:
        isFolder = false
      }

      let parentId = mapIdentifierToCore(parentIdentifier)
      do {
        // Re-import recovery: when `mayAlreadyExist` is set for a regular file without local
        // contents (`url == nil`), match the existing remote item by parent + case-insensitive
        // filename so re-imported dataless items reconnect cleanly instead of getting stuck.
        if !isFolder, url == nil, mayAlreadyExist,
           let matched = try findExistingItemByName(parentIdentifier: parentId, filename: filename)
        {
          if progress.totalUnitCount > 0 {
            progress.completedUnitCount = progress.totalUnitCount
          }
          complete(makeProviderItem(metadata: matched), pendingLocalFields, false, nil)
          return
        }

        let tempDir = try resolveTemporaryDirectoryURL()
        let outcome = try service.createItem(
          parentIdentifier: parentId,
          filename: filename,
          isFolder: isFolder,
          contentsURL: isFolder ? nil : url,
          mayAlreadyExist: mayAlreadyExist,
          temporaryDirectoryURL: tempDir,
          progress: progress
        )
        if progress.isCancelled || gate.isCompleted {
          complete(nil, [], false, CocoaError(.userCancelled))
          return
        }
        if progress.totalUnitCount > 0 {
          progress.completedUnitCount = progress.totalUnitCount
        }
        complete(makeProviderItem(metadata: outcome.item), pendingLocalFields, false, nil)
      } catch {
        complete(nil, [], false, translateAndHandleError(error))
      }
    }
    return progress
  }

  public func modifyItem(
    _ item: NSFileProviderItem,
    baseVersion version: NSFileProviderItemVersion,
    changedFields: NSFileProviderItemFields,
    contents newContents: URL?,
    options: NSFileProviderModifyItemOptions = [],
    request: NSFileProviderRequest,
    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 100)
    let regId = activeProgresses.register(progress)
    let itemIdentifier = item.itemIdentifier
    let parentIdentifier = item.parentItemIdentifier
    let filename = item.filename
    let contentType = item.contentType
    let symlinkTargetPath = item.symlinkTargetPath ?? nil
    let parentChanged = changedFields.contains(.parentItemIdentifier)
    let filenameChanged = changedFields.contains(.filename)
    let contentsChanged = changedFields.contains(.contents)
    let pendingLocalFields = OutpostDriveFileTypePolicy.localOnlyPendingFields(from: changedFields)
    let baseWriteETag = FileProviderItemMetadata.extractWriteETag(fromContentVersion: version.contentVersion)
    let itemBox = SendableBox(item)
    let versionBox = SendableBox(version)
    let gate = OnceGate()
    let completionBox = SendableBox(completionHandler)

    let complete: @Sendable (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void = {
      [activeProgresses] updated, pending, shouldFetch, error in
      activeProgresses.unregister(regId)
      _ = gate.runOnce {
        completionBox.value(updated, pending, shouldFetch, error)
      }
    }
    progress.cancellationHandler = {
      complete(nil, [], false, CocoaError(.userCancelled))
    }

    enqueueWork { [self] in
      if progress.isCancelled || gate.isCompleted {
        complete(nil, [], false, CocoaError(.userCancelled))
        return
      }
      if let itemSentinelErr = rejectSpecialIdentifier(itemIdentifier, allowRoot: false) {
        complete(nil, [], false, itemSentinelErr)
        return
      }
      if parentChanged, let parentSentinelErr = rejectSpecialIdentifier(parentIdentifier, allowRoot: true) {
        complete(nil, [], false, parentSentinelErr)
        return
      }
      if let preflightError = preflightSyncControlError() {
        complete(nil, [], false, preflightError)
        return
      }

      let didAccess = newContents?.startAccessingSecurityScopedResource() ?? false
      defer {
        if didAccess {
          newContents?.stopAccessingSecurityScopedResource()
        }
      }

      // IMPORTANT: NEVER check OutpostDriveIgnoreList or return `excludedFromSync` in `modifyItem`!
      // Already-synced items renamed during backup-by-rename saves (`x.md` -> `x.md~`) must sync cleanly
      // so item IDs and active Share Links survive.

      if let refusal = OutpostDriveFileTypePolicy.refusalReasonOnModify(
        contentType: contentType,
        symlinkTargetPath: symlinkTargetPath,
        contentsURL: newContents
      ) {
        let refusedError = NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.cannotSynchronize.rawValue,
          userInfo: [NSLocalizedDescriptionKey: refusal]
        )
        complete(nil, [], false, refusedError)
        return
      }

      let coreId = mapIdentifierToCore(itemIdentifier)
      let parentId = mapIdentifierToCore(parentIdentifier)

      // Pure local-only metadata edits (Finder tags, xattrs, lastUsedDate, favoriteRank,
      // fileSystemFlags, typeAndCreator, or timestamps alone) succeed immediately as a metadata
      // no-op returning `stillPendingFields == changedFields` (macOS 12+ preserves them locally
      // without overwriting or retrying, and zero bytes are uploaded).
      if OutpostDriveFileTypePolicy.isLocalMetadataOnlyChange(changedFields) {
        let cached = service.stateStore.cachedItem(for: coreId)
        let noOpItem = OutpostDriveFileProviderItem.metadataNoOpItem(
          basedOn: itemBox.value,
          baseVersion: versionBox.value,
          cachedRecord: cached,
          writeEnabled: service.isWriteEnabled(),
          contentPolicy: resolveContentPolicy(forItemIdentifier: coreId)
        )
        progress.completedUnitCount = progress.totalUnitCount
        complete(noOpItem, changedFields, false, nil)
        return
      }

      // Resource-fork-only / identical-data-fork fast path: macOS reports resource fork edits
      // under `.contents`. Before skipping upload, verify against the live server item that
      // BOTH `writeETag` and `contentSha256` match so a stale local cache entry can never drop a real edit!
      var effectiveContentsChanged = contentsChanged
      if contentsChanged,
         let newContents,
         let baseWriteETag,
         let cached = service.stateStore.cachedItem(for: coreId),
         !cached.isFolder,
         cached.writeETag == baseWriteETag,
         let localSha256 = OutpostDriveFileTypePolicy.dataForkSHA256Hex(at: newContents),
         cached.contentSha256?.lowercased() == localSha256
      {
        if let liveMeta = try? service.fetchItem(identifier: coreId),
           !liveMeta.isFolder,
           liveMeta.writeETag == baseWriteETag,
           let freshCached = service.stateStore.cachedItem(for: coreId),
           freshCached.writeETag == baseWriteETag,
           freshCached.contentSha256?.lowercased() == localSha256
        {
          if !parentChanged && !filenameChanged {
            progress.completedUnitCount = progress.totalUnitCount
            complete(makeProviderItem(metadata: liveMeta), pendingLocalFields, false, nil)
            return
          }
          effectiveContentsChanged = false
        }
      }

      do {
        let tempDir = try resolveTemporaryDirectoryURL()
        let outcome = try service.modifyItem(
          itemIdentifier: coreId,
          parentIdentifier: parentId,
          filename: filename,
          parentChanged: parentChanged,
          filenameChanged: filenameChanged,
          contentsChanged: effectiveContentsChanged,
          baseWriteETag: baseWriteETag,
          contentsURL: effectiveContentsChanged ? newContents : nil,
          temporaryDirectoryURL: tempDir,
          progress: progress
        )
        if progress.isCancelled || gate.isCompleted {
          complete(nil, [], false, CocoaError(.userCancelled))
          return
        }
        contentETagCache.remove(itemId: coreId)
        if progress.totalUnitCount > 0 {
          progress.completedUnitCount = progress.totalUnitCount
        }
        let shouldFetch = hooks.shouldFetchContentOnModify?(outcome.item.itemIdentifier) ?? false
        complete(makeProviderItem(metadata: outcome.item), pendingLocalFields, shouldFetch, nil)
      } catch {
        complete(nil, [], false, translateAndHandleError(error))
      }
    }
    return progress
  }

  public func deleteItem(
    identifier: NSFileProviderItemIdentifier,
    baseVersion version: NSFileProviderItemVersion,
    options: NSFileProviderDeleteItemOptions = [],
    request: NSFileProviderRequest,
    completionHandler: @escaping (Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 1)
    let regId = activeProgresses.register(progress)
    let baseWriteETag = FileProviderItemMetadata.extractWriteETag(fromContentVersion: version.contentVersion)
    let isRecursive = options.contains(.recursive)
    let gate = OnceGate()
    let completionBox = SendableBox(completionHandler)

    let complete: @Sendable (Error?) -> Void = { [activeProgresses] error in
      activeProgresses.unregister(regId)
      _ = gate.runOnce {
        completionBox.value(error)
      }
    }
    progress.cancellationHandler = {
      complete(CocoaError(.userCancelled))
    }

    enqueueWork { [self] in
      if progress.isCancelled || gate.isCompleted {
        complete(CocoaError(.userCancelled))
        return
      }
      if let sentinelErr = rejectSpecialIdentifier(identifier, allowRoot: false) {
        complete(sentinelErr)
        return
      }
      if let preflightError = preflightSyncControlError() {
        complete(preflightError)
        return
      }
      let coreId = mapIdentifierToCore(identifier)
      do {
        // Apple's FileProvider contract: a non-recursive delete of a non-empty folder MUST
        // fail with `NSFileProviderError.directoryNotEmpty` instead of trashing unseen remote children.
        if !isRecursive {
          let isFolder: Bool
          if let cached = service.stateStore.cachedItem(for: coreId) {
            isFolder = cached.isFolder
          } else {
            do {
              let fetched = try service.fetchItem(identifier: coreId)
              isFolder = fetched.isFolder
            } catch FileProviderError.noSuchItem {
              contentETagCache.remove(itemId: coreId)
              progress.completedUnitCount = 1
              complete(nil)
              return
            }
          }
          if isFolder {
            let children = try service.enumerateItems(parentIdentifier: coreId, cursor: nil, limit: 1)
            if !children.items.isEmpty {
              let notEmptyErr = NSError(
                domain: NSFileProviderErrorDomain,
                code: NSFileProviderError.directoryNotEmpty.rawValue,
                userInfo: [NSLocalizedDescriptionKey: "Directory is not empty."]
              )
              complete(notEmptyErr)
              return
            }
          }
        }

        _ = try service.deleteItem(itemIdentifier: coreId, baseWriteETag: baseWriteETag)
        contentETagCache.remove(itemId: coreId)
        progress.completedUnitCount = 1
        complete(nil)
      } catch let fpError as FileProviderError {
        if case .activeShareLinkHold(let activeCount, let holdId, _) = fpError {
          hooks.onTrashHoldStaged?(coreId, holdId, activeCount)
        }
        complete(translateAndHandleError(fpError))
      } catch {
        complete(translateAndHandleError(error))
      }
    }
    return progress
  }

  public func enumerator(
    for containerItemIdentifier: NSFileProviderItemIdentifier,
    request: NSFileProviderRequest
  ) throws -> NSFileProviderEnumerator {
    // Explicit `supportsSyncingTrash = false`: Apple's SDK contract requires failing
    // `.trashContainer` enumeration with `NSCocoaErrorDomain` / `NSFeatureUnsupportedError`.
    if containerItemIdentifier == .trashContainer {
      throw NSError(
        domain: NSCocoaErrorDomain,
        code: NSFeatureUnsupportedError,
        userInfo: [NSLocalizedDescriptionKey: "Outpost Drive routes deletions directly to Outpost server Trash."]
      )
    }
    if let lockErr = preflightLockError() {
      throw lockErr
    }
    guard service.authStore.getSignInMarker().signedIn else {
      notifyPendingRevocationIfPresent()
      throw translateAndHandleError(FileProviderError.notAuthenticated)
    }
    return OutpostDriveFileProviderEnumerator(
      containerIdentifier: containerItemIdentifier,
      adapter: self
    )
  }

  // MARK: - NSFileProviderThumbnailing (Best-effort server thumbnails, instant OS icon fallback, zero hydration)

  public func fetchThumbnails(
    for itemIdentifiers: [NSFileProviderItemIdentifier],
    requestedSize size: CGSize,
    perThumbnailCompletionHandler: @escaping (NSFileProviderItemIdentifier, Data?, Error?) -> Void,
    completionHandler: @escaping (Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: Int64(max(itemIdentifiers.count, 1)))
    let regId = activeProgresses.register(progress)
    let perItemBox = SendableBox(perThumbnailCompletionHandler)
    let completionBox = SendableBox(completionHandler)
    let deliveryGate = ThumbnailDeliveryGate()

    let completeAll: @Sendable (Error?) -> Void = { [activeProgresses] error in
      activeProgresses.unregister(regId)
      _ = deliveryGate.finish {
        completionBox.value(error)
      }
    }
    progress.cancellationHandler = {
      completeAll(CocoaError(.userCancelled))
    }

    enqueueWork { [self] in
      let signedIn = service.authStore.getSignInMarker().signedIn
      if !signedIn {
        notifyPendingRevocationIfPresent()
      }
      let isUnavailable = (preflightSyncControlError() != nil) || !signedIn
      for identifier in itemIdentifiers {
        if progress.isCancelled {
          completeAll(CocoaError(.userCancelled))
          return
        }
        if isUnavailable || identifier == .rootContainer || identifier == .workingSet || identifier == .trashContainer {
          guard deliveryGate.deliverPerItem({
            perItemBox.value(identifier, nil, nil)
          }) else {
            return
          }
          progress.completedUnitCount += 1
          continue
        }
        let data = service.fetchThumbnail(itemIdentifier: identifier.rawValue)
        if progress.isCancelled {
          completeAll(CocoaError(.userCancelled))
          return
        }
        // Returning (nil, nil) displays macOS's standard file-type icon immediately without hydrating the file.
        guard deliveryGate.deliverPerItem({
          perItemBox.value(identifier, data, nil)
        }) else {
          return
        }
        progress.completedUnitCount += 1
      }
      completeAll(nil)
    }
    return progress
  }

  // MARK: - NSFileProviderServicing & NSFileProviderCustomAction (clean seams for #1354)

  public func supportedServiceSources(
    for itemIdentifier: NSFileProviderItemIdentifier,
    completionHandler: @escaping ([NSFileProviderServiceSource]?, Error?) -> Void
  ) -> Progress {
    completionHandler([xpcServiceSource], nil)
    return Progress(totalUnitCount: 1)
  }

  public func performAction(
    identifier actionIdentifier: NSFileProviderExtensionActionIdentifier,
    onItemsWithIdentifiers itemIdentifiers: [NSFileProviderItemIdentifier],
    completionHandler: @escaping (Error?) -> Void
  ) -> Progress {
    if let customActionHandler = hooks.customActionHandler {
      let box = SendableBox(completionHandler)
      return customActionHandler(actionIdentifier, itemIdentifiers) { error in
        box.value(error)
      }
    }
    let error = NSError(
      domain: NSCocoaErrorDomain,
      code: NSFeatureUnsupportedError,
      userInfo: [NSLocalizedDescriptionKey: "Custom action '\(actionIdentifier.rawValue)' is not configured."]
    )
    completionHandler(error)
    return Progress(totalUnitCount: 1)
  }

  // MARK: - Internal Helpers (Shared with Enumerator)

  func enqueueWork(_ block: @escaping @Sendable () -> Void) {
    workQueue.addOperation(block)
  }

  func mapIdentifierToCore(_ identifier: NSFileProviderItemIdentifier) -> String {
    if identifier == .rootContainer {
      return FileProviderConstants.rootIdentifier
    }
    if identifier == .workingSet {
      return FileProviderConstants.workingSetIdentifier
    }
    return identifier.rawValue
  }

  private func rejectSpecialIdentifier(
    _ identifier: NSFileProviderItemIdentifier,
    allowRoot: Bool
  ) -> NSError? {
    if identifier == .trashContainer {
      return NSError(
        domain: NSCocoaErrorDomain,
        code: NSFeatureUnsupportedError,
        userInfo: [NSLocalizedDescriptionKey: "Outpost Drive does not sync macOS Trash; deletions route directly to Outpost server Trash."]
      )
    }
    if identifier == .workingSet {
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.noSuchItem.rawValue,
        userInfo: [NSLocalizedDescriptionKey: "The working set identifier cannot be used as a file item."]
      )
    }
    if !allowRoot && identifier == .rootContainer {
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.cannotSynchronize.rawValue,
        userInfo: [NSLocalizedDescriptionKey: "This operation is not supported on the Drive root folder."]
      )
    }
    return nil
  }

  private func notifyPendingRevocationIfPresent() {
    if case .present(let pending) = service.authStore.readPendingRevocationMarkerStatus() {
      hooks.onAuthRevoked?(pending.action)
    }
  }

  private func findExistingItemByName(
    parentIdentifier: String,
    filename: String
  ) throws -> FileProviderItemMetadata? {
    var cursor: String?
    for _ in 0..<25 {
      let page = try service.enumerateItems(parentIdentifier: parentIdentifier, cursor: cursor)
      if let match = page.items.first(where: {
        !$0.isFolder && $0.filename.caseInsensitiveCompare(filename) == .orderedSame
      }) {
        return match
      }
      if page.hasMore, let next = page.nextCursor {
        cursor = next
      } else {
        break
      }
    }
    return nil
  }

  func currentAccountKey() -> OutpostDriveAccountKey? {
    let marker = service.authStore.getSignInMarker()
    guard marker.signedIn,
          let instanceUrl = marker.instanceUrl,
          let userId = marker.userId,
          !instanceUrl.isEmpty,
          !userId.isEmpty else {
      return nil
    }
    return OutpostDriveAccountKey(instanceUrl: instanceUrl, userId: userId)
  }

  func snapshotMarkedItemIDs() -> Set<String> {
    contentPolicyResolver.snapshotMarkedItemIDs(forAccount: currentAccountKey())
  }

  func resolveContentPolicy(forItemIdentifier itemIdentifier: String) -> NSFileProviderContentPolicy {
    contentPolicyResolver.contentPolicy(
      forItemIdentifier: itemIdentifier,
      forAccount: currentAccountKey()
    )
  }

  func makeProviderItem(
    metadata: FileProviderItemMetadata,
    markedItemIDs: Set<String>? = nil
  ) -> OutpostDriveFileProviderItem {
    let policy: NSFileProviderContentPolicy
    if let markedItemIDs {
      policy = contentPolicyResolver.contentPolicy(
        forItemIdentifier: metadata.itemIdentifier,
        markedItemIDs: markedItemIDs
      )
    } else {
      policy = resolveContentPolicy(forItemIdentifier: metadata.itemIdentifier)
    }
    let suffix = hooks.metadataVersionSuffix?(metadata)
    return OutpostDriveFileProviderItem(
      metadata: metadata,
      contentPolicy: policy,
      metadataVersionSuffix: suffix
    )
  }

  func preflightLockError() -> NSError? {
    if controlStateStore?.isLocked() == true {
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.notAuthenticated.rawValue,
        userInfo: [NSLocalizedDescriptionKey: "Outpost Drive is locked pending re-sign-in."]
      )
    }
    return nil
  }

  func preflightPauseOrConfigError() -> NSError? {
    if let configurationFailureError {
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.cannotSynchronize.rawValue,
        userInfo: [NSLocalizedDescriptionKey: "Outpost Drive configuration error: \(configurationFailureError.localizedDescription)"]
      )
    }
    if controlStateStore?.isPaused() == true {
      let doc = controlStateStore?.load()
      let message: String
      if let compat = doc?.compatibilityState, compat.status == .appTooOld, let msg = compat.message, !msg.isEmpty {
        message = msg
      } else if let reason = doc?.pauseState.reason, !reason.isEmpty {
        message = reason
      } else {
        message = "Outpost Drive sync is paused."
      }
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.cannotSynchronize.rawValue,
        userInfo: [NSLocalizedDescriptionKey: message]
      )
    }
    return nil
  }

  func preflightSyncControlError() -> NSError? {
    preflightLockError() ?? preflightPauseOrConfigError()
  }

  func translateAndHandleError(_ error: Error) -> NSError {
    if case FileProviderError.appTooOld(let minRev, let serverVersion, let message) = error {
      recordAppTooOldPausedState(
        minProtocolRevision: minRev,
        serverVersion: serverVersion,
        message: message
      )
    }
    return OutpostDriveErrorMapper.toNSError(
      error,
      makeItem: { [self] meta in
        makeProviderItem(metadata: meta)
      }
    )
  }

  private func recordAppTooOldPausedState(
    minProtocolRevision: Int?,
    serverVersion: String?,
    message: String
  ) {
    let now = OutpostISO8601.format(clock())
    let compat = DriveCompatibilityState(
      status: .appTooOld,
      clientProtocolRevision: service.protocolRevision,
      serverMinProtocolRevision: minProtocolRevision,
      message: message,
      recordedAt: now
    )
    try? controlStateStore?.setCompatibility(compat, now: now)
    // Preserve an existing explicit user pause (and its reason) instead of clobbering it.
    let existingPause = controlStateStore?.load()?.pauseState
    if existingPause?.isPaused != true {
      try? controlStateStore?.setPaused(true, by: .compatibility, reason: message, now: now)
    }
    hooks.onCompatibilityAppTooOld?(minProtocolRevision, serverVersion, message)
  }

  private func resolveTemporaryDirectoryURL() throws -> URL {
    let dir = try temporaryDirectoryProvider()
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  // MARK: - Production Assembly

  private struct ProductionComponents {
    let service: FileProviderService
    let marksStore: AvailableOfflineMarksStore?
    let controlStateStore: ControlStateStore?
    let temporaryDirectoryProvider: @Sendable () throws -> URL
    let xpcHandler: any OutpostDriveExtensionXPCProtocol
    let configurationError: Error?
  }

  private static func buildProductionComponents(
    domain: NSFileProviderDomain,
    config: OutpostDriveMacConfig,
    bundle: Bundle,
    layoutOverride: OutpostDriveAppGroupLayout?,
    userDefaults: UserDefaults,
    xpcHandler: (any OutpostDriveExtensionXPCProtocol)?,
    hooks: OutpostDriveAdapterHooks
  ) -> ProductionComponents {
    let resolvedLayout = layoutOverride
      ?? OutpostDriveAppGroupLayout.resolve(appGroupID: config.appGroupID)

    var sessionFactory: OutpostURLSessionFactoring = OutpostURLSessionFactory()
    var configurationError: Error?
    if let resolvedLayout {
      let caStore = OutpostDriveCustomCAStore(layout: resolvedLayout)
      do {
        sessionFactory = try caStore.makeSessionFactory()
      } catch {
        configurationError = error
      }
    } else {
      configurationError = FileProviderError.configurationError(
        "App Group container '\(config.appGroupID)' could not be resolved; failing closed."
      )
    }

    let authStore = OutpostAuthStoreCore.fromBundle(
      bundle,
      profile: .drive,
      sessionFactory: sessionFactory
    )
    let httpClient = URLSessionFileProviderHttpClient(
      mode: .drive,
      sessionFactory: sessionFactory
    )
    let tokenProvider = AuthStoreStreamingTusTokenProvider(authStore: authStore)
    let streamingTusUploader = StreamingTusFileProviderUploader(
      tokenProvider: tokenProvider,
      protocolHeaderName: OutpostClientProfile.drive.protocolHeaderName,
      sessionFactory: sessionFactory
    )

    let stateStore: FileProviderStateStore
    let conflictStore: FileProviderConflictHandoffStore
    let trashHoldCoordinator: FileProviderTrashHoldCoordinating
    if let resolvedLayout {
      stateStore = FileProviderStateStore(rootDirectoryURL: resolvedLayout.fileProviderStateDirectoryURL)
      conflictStore = FileProviderConflictHandoffStore(rootDirectoryURL: resolvedLayout.fileProviderConflictsDirectoryURL)
      trashHoldCoordinator = FileProviderTrashHoldStore(rootDirectoryURL: resolvedLayout.rootDirectoryURL)
    } else {
      stateStore = FileProviderStateStore.fromBundle(bundle, profile: .drive)
      conflictStore = FileProviderConflictHandoffStore.fromBundle(bundle, profile: .drive)
      trashHoldCoordinator = FileProviderTrashHoldStore.fromBundle(bundle, profile: .drive)
    }

    let signalingConfig = config
    let service = FileProviderService(
      authStore: authStore,
      httpClient: httpClient,
      stateStore: stateStore,
      conflictHandoffStore: conflictStore,
      trashHoldCoordinator: trashHoldCoordinator,
      backgroundUploader: streamingTusUploader,
      profile: .drive,
      onParentRefreshNeeded: { _ in
        let safeDomain = OutpostDriveDomainFactory.makeDomain(config: signalingConfig)
        NSFileProviderManager(for: safeDomain)?.signalEnumerator(for: .workingSet) { _ in }
      },
      onAuthRevoked: hooks.onAuthRevoked
    )

    let marksStore = resolvedLayout.map { AvailableOfflineMarksStore(layout: $0) }
    let controlStateStore = resolvedLayout.map { ControlStateStore(layout: $0) }
    let resolvedXPCHandler = xpcHandler ?? OutpostDriveExtensionScaffoldXPCHandler(config: config)

    return ProductionComponents(
      service: service,
      marksStore: marksStore,
      controlStateStore: controlStateStore,
      temporaryDirectoryProvider: defaultTemporaryDirectoryProvider(config: config),
      xpcHandler: resolvedXPCHandler,
      configurationError: configurationError
    )
  }

  private static func defaultTemporaryDirectoryProvider(
    config: OutpostDriveMacConfig
  ) -> @Sendable () throws -> URL {
    {
      let safeDomain = OutpostDriveDomainFactory.makeDomain(config: config)
      guard let manager = NSFileProviderManager(for: safeDomain) else {
        throw FileProviderError.localIOError(
          "NSFileProviderManager is unavailable for domain '\(config.domainIdentifier)'."
        )
      }
      return try manager.temporaryDirectoryURL()
    }
  }
}
