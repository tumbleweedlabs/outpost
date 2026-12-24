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

/// Compact adapter-level sync anchor (`<= 64 bytes`, strictly below Apple's 500-byte
/// `NSFileProviderSyncAnchor` limit in `NSFileProviderEnumerating.h:99`) combining the
/// server delta cursor (`seq`) with a 16-hex-char `snapshot_id` pointing to the bounded
/// App Group `OutpostDriveAnchorSnapshotStore`.
///
/// Backwards-compatible with plain `FileProviderSyncAnchor` (`{"seq": N}`) and legacy
/// inline `marked_item_ids` JSON payloads.
public struct OutpostDriveSyncAnchorPayload: Codable, Equatable, Sendable {
  public let seq: Int64
  public let snapshotId: String?
  /// Legacy inline fields retained strictly for decoding pre-#1354 anchors (never emitted on encode).
  public let legacyMarkedItemIds: [String]?
  public let legacyDecoratedItemSignatures: [String: String]?

  public enum CodingKeys: String, CodingKey {
    case seq
    case snapshotId = "snapshot_id"
    case legacyMarkedItemIds = "marked_item_ids"
    case legacyDecoratedItemSignatures = "decorated_item_signatures"
  }

  public init(
    seq: Int64,
    snapshotId: String? = nil
  ) {
    self.seq = max(0, seq)
    self.snapshotId = snapshotId
    self.legacyMarkedItemIds = nil
    self.legacyDecoratedItemSignatures = nil
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.seq = max(0, try container.decode(Int64.self, forKey: .seq))
    self.snapshotId = try container.decodeIfPresent(String.self, forKey: .snapshotId)
    self.legacyMarkedItemIds = try container.decodeIfPresent([String].self, forKey: .legacyMarkedItemIds)?.sorted()
    self.legacyDecoratedItemSignatures = try container.decodeIfPresent([String: String].self, forKey: .legacyDecoratedItemSignatures)
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(seq, forKey: .seq)
    if let snapshotId, !snapshotId.isEmpty {
      try container.encode(snapshotId, forKey: .snapshotId)
    }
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
      return OutpostDriveSyncAnchorPayload(seq: legacy.seq, snapshotId: nil)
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

/// Thread-safe, deduplicated closed-app revocation gate separating:
/// - `blocked` (immediately returns `NSFileProviderError.notAuthenticated` across callbacks),
/// - `activeAction` (strict in-lock deduplication so concurrent 401s never double-start teardown),
/// - `completedAction` (once `.wipe` completes, a late `.lock` can never rewrite locked state), and
/// - `lastDeferredAt` (retry throttle for `.deferredTransientError` / `.deferredAppTooOld`).
private final class RevocationEnforcementGate: @unchecked Sendable {
  private let lock = NSLock()
  private var blocked = false
  private var activeTask: Task<DriveRevocationOutcome?, Never>?
  private var activeAction: DriveRevocationAction?
  private var completedAction: DriveRevocationAction?
  private var pendingUpgradeToWipe = false
  private var pendingUpgradeReason: String?
  private var lastDeferredAt: Date?
  private let retryCooldownSeconds: TimeInterval
  private let clock: @Sendable () -> Date

  init(
    retryCooldownSeconds: TimeInterval = 5.0,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.retryCooldownSeconds = max(0, retryCooldownSeconds)
    self.clock = clock
  }

  var isBlocked: Bool {
    lock.withLock { blocked }
  }

  var isRunning: Bool {
    lock.withLock { activeAction != nil }
  }

  var hasCompletedTeardown: Bool {
    lock.withLock { completedAction != nil }
  }

  func resetDeferredThrottle() {
    lock.withLock { lastDeferredAt = nil }
  }

  func markBlocked(_ value: Bool) {
    lock.withLock { blocked = value }
  }

  func triggerConfirmed(
    action: DriveRevocationAction,
    reason: String?,
    coordinator: DriveRevocationCoordinator?,
    onCompleted: (@Sendable (DriveRevocationOutcome) -> Void)? = nil
  ) {
    let shouldStartTask = lock.withLock { () -> Bool in
      blocked = true
      // Once a terminal `.wipe` has already succeeded, never let a stale `.lock` rewrite locked state.
      if completedAction == .wipe && action == .lock {
        return false
      }
      if activeAction != nil {
        if action == .wipe && activeAction != .wipe {
          pendingUpgradeToWipe = true
          pendingUpgradeReason = reason
        }
        return false
      }
      guard coordinator != nil else {
        return false
      }
      activeAction = action
      return true
    }

    guard shouldStartTask, let coordinator else { return }

    let task = Task<DriveRevocationOutcome?, Never> { [weak self] in
      var currentAction = action
      var currentReason = reason
      var finalOutcome: DriveRevocationOutcome?

      while true {
        let outcome = await coordinator.executeConfirmedTeardown(
          action: currentAction,
          reason: currentReason
        )
        finalOutcome = outcome
        onCompleted?(outcome)

        guard let self else { return finalOutcome }
        let nextWipe: (Bool, String?) = self.lock.withLock {
          switch outcome {
          case .wiped:
            self.completedAction = .wipe
            self.blocked = true
          case .locked:
            if self.completedAction != .wipe {
              self.completedAction = .lock
            }
            self.blocked = true
          case .failed:
            // Keep blocked = true so callbacks fail closed, but leave completedAction nil
            // so the next preflight sees the retained PendingRevocationMarker and retries!
            self.blocked = true
          case .tokenStillValid, .alreadySignedOut, .deferredAppTooOld, .deferredTransientError:
            break
          }

          if self.pendingUpgradeToWipe && self.completedAction != .wipe {
            let r = self.pendingUpgradeReason
            self.pendingUpgradeToWipe = false
            self.pendingUpgradeReason = nil
            self.activeAction = .wipe
            return (true, r)
          }
          self.pendingUpgradeToWipe = false
          self.pendingUpgradeReason = nil
          self.activeTask = nil
          self.activeAction = nil
          return (false, nil)
        }
        if nextWipe.0 {
          currentAction = .wipe
          currentReason = nextWipe.1
          continue
        }
        return finalOutcome
      }
    }

    lock.withLock {
      if activeAction != nil {
        activeTask = task
      }
    }
  }

  func triggerPendingIfNeeded(
    coordinator: DriveRevocationCoordinator?,
    bypassThrottle: Bool = false,
    onCompleted: (@Sendable (DriveRevocationOutcome) -> Void)? = nil
  ) {
    guard let coordinator else { return }
    let now = clock()
    let shouldStart = lock.withLock { () -> Bool in
      if activeAction != nil { return false }
      if !bypassThrottle,
         let lastDeferredAt,
         now.timeIntervalSince(lastDeferredAt) < retryCooldownSeconds {
        return false
      }
      blocked = true
      activeAction = .lock
      return true
    }
    guard shouldStart else { return }

    let task = Task<DriveRevocationOutcome?, Never> { [weak self] in
      let outcome = await coordinator.executePendingRevocationIfNeeded()
      if let outcome {
        onCompleted?(outcome)
      }
      guard let self else { return outcome }
      let upgradedToWipe: (Bool, String?) = self.lock.withLock {
        switch outcome {
        case .wiped:
          self.completedAction = .wipe
          self.blocked = true
          self.lastDeferredAt = nil
        case .locked:
          if self.completedAction != .wipe {
            self.completedAction = .lock
          }
          self.blocked = true
          self.lastDeferredAt = nil
        case .failed:
          self.blocked = true
        case .deferredTransientError, .deferredAppTooOld:
          // Clear sticky `blocked` so recovery can succeed; the durable UnconfirmedRevocationDocument
          // still gates preflight until confirmed and throttles retries via `lastDeferredAt`.
          self.blocked = false
          self.lastDeferredAt = self.clock()
        case .tokenStillValid, .alreadySignedOut, nil:
          self.blocked = false
          self.lastDeferredAt = nil
        }

        if self.pendingUpgradeToWipe && self.completedAction != .wipe {
          let r = self.pendingUpgradeReason
          self.pendingUpgradeToWipe = false
          self.pendingUpgradeReason = nil
          self.activeAction = .wipe
          self.blocked = true
          return (true, r)
        }
        self.pendingUpgradeToWipe = false
        self.pendingUpgradeReason = nil
        self.activeTask = nil
        self.activeAction = nil
        return (false, nil)
      }
      if upgradedToWipe.0 {
        let wipeOutcome = await coordinator.executeConfirmedTeardown(
          action: .wipe,
          reason: upgradedToWipe.1
        )
        onCompleted?(wipeOutcome)
        self.lock.withLock {
          if case .wiped = wipeOutcome {
            self.completedAction = .wipe
          }
          self.blocked = true
          self.activeTask = nil
          self.activeAction = nil
        }
        return wipeOutcome
      }
      return outcome
    }

    lock.withLock {
      if activeAction != nil {
        activeTask = task
      }
    }
  }

  /// Serializes XPC `triggerRevocationCheck` through the same gate so concurrent File Provider
  /// callbacks are blocked while confirmation/teardown runs, and state updates stay consistent.
  func runGatedCheck(
    _ body: @escaping @Sendable () async -> DriveRevocationOutcome?
  ) async -> DriveRevocationOutcome? {
    // Wait for any already-running teardown task first.
    _ = await waitForActiveTeardown()
    lock.withLock {
      blocked = true
      activeAction = .lock
      lastDeferredAt = nil
    }
    let outcome = await body()
    lock.withLock {
      switch outcome {
      case .wiped:
        completedAction = .wipe
        blocked = true
      case .locked:
        if completedAction != .wipe {
          completedAction = .lock
        }
        blocked = true
      case .failed:
        blocked = true
      case .deferredTransientError, .deferredAppTooOld:
        blocked = false
        lastDeferredAt = clock()
      case .tokenStillValid, .alreadySignedOut, nil:
        blocked = false
      }
      activeAction = nil
      activeTask = nil
    }
    return outcome
  }

  func waitForActiveTeardown() async -> DriveRevocationOutcome? {
    while true {
      guard let task = lock.withLock({ activeTask }) else {
        return nil
      }
      let result = await task.value
      if lock.withLock({ activeTask }) == nil {
        return result
      }
    }
  }
}

/// Bridges `FileProviderService.onAuthRevoked` back to the owning adapter without
/// retaining a strong reference cycle.
private final class WeakAdapterRevocationBridge: @unchecked Sendable {
  private let lock = NSLock()
  private weak var adapter: OutpostDriveReplicatedExtensionAdapter?
  private let fallbackHook: (@Sendable (DriveRevocationAction) -> Void)?

  init(fallbackHook: (@Sendable (DriveRevocationAction) -> Void)?) {
    self.fallbackHook = fallbackHook
  }

  func attach(_ adapter: OutpostDriveReplicatedExtensionAdapter) {
    lock.withLock { self.adapter = adapter }
  }

  func handle(_ action: DriveRevocationAction) {
    let target = lock.withLock { adapter }
    if let target {
      target.enforceRevocation(action: action, reason: nil)
    } else {
      fallbackHook?(action)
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
        adapter.refreshActiveShareLinksIfNeeded(force: false)
        // `.drive` mode relies on native macOS `fileproviderd` pending items — never calls iOS `replayPendingSaves`.
        let result = try adapter.service.enumerateItems(parentIdentifier: parentId, cursor: cursor)
        let markedIds = adapter.snapshotMarkedItemIDs()
        let decorationSnapshot = adapter.snapshotDecorations()
        let providerItems = result.items.map {
          adapter.makeProviderItem(
            metadata: $0,
            markedItemIDs: markedIds,
            decorationSnapshot: decorationSnapshot
          )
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
        adapter.refreshActiveShareLinksIfNeeded(force: false)
        let changes = try adapter.service.enumerateChanges(since: FileProviderSyncAnchor(seq: decodedAnchor.seq))
        let currentMarkedIds = adapter.snapshotMarkedItemIDs()
        let currentDecSnapshot = adapter.snapshotDecorations()
        let currentDecSignatures = adapter.decorationResolver.decorationSignatures(from: currentDecSnapshot)

        let priorSnapshot = decodedAnchor.snapshotId.flatMap { adapter.anchorSnapshotStore.load(snapshotId: $0) }
        let previousMarkedIds: Set<String> = priorSnapshot.map { Set($0.markedItemIds) }
          ?? Set(decodedAnchor.legacyMarkedItemIds ?? [])
        let previousDecSignatures: [String: String] = priorSnapshot?.decoratedItemSignatures
          ?? (decodedAnchor.legacyDecoratedItemSignatures ?? [:])

        var updatedItems: [OutpostDriveFileProviderItem] = changes.updatedItems.map {
          adapter.makeProviderItem(
            metadata: $0,
            markedItemIDs: currentMarkedIds,
            decorationSnapshot: currentDecSnapshot
          )
        }
        var deletedIds = changes.deletedItemIdentifiers

        // Emit locally toggled Available Offline marks AND decoration transitions
        // (Conflict / Sync Error / Share Link added or cleared) when the final page of
        // server changes completes so `fileproviderd` picks up updated `contentPolicy`,
        // `decorations`, and `metadataVersion` even when zero server changes occurred.
        // One failing per-item lookup NEVER aborts the whole change feed; its prior snapshot
        // state is retained so the next pass retries just that item.
        var nextAnchorMarkedIds: Set<String>
        var nextAnchorDecSignatures: [String: String]
        if !changes.hasMore {
          nextAnchorMarkedIds = currentMarkedIds
          nextAnchorDecSignatures = currentDecSignatures

          let alreadyEmitted = Set(changes.updatedItems.map(\.itemIdentifier))
            .union(deletedIds)
          let toggledMarks = previousMarkedIds.symmetricDifference(currentMarkedIds)
          let allDecKeys = Set(previousDecSignatures.keys).union(currentDecSignatures.keys)
          let changedDecorations = allDecKeys.filter { key in
            previousDecSignatures[key] != currentDecSignatures[key]
          }
          let localChangedIds = toggledMarks.union(changedDecorations).sorted()
          for itemId in localChangedIds where !alreadyEmitted.contains(itemId) {
            do {
              let refreshed = try adapter.service.fetchItem(identifier: itemId)
              updatedItems.append(
                adapter.makeProviderItem(
                  metadata: refreshed,
                  markedItemIDs: currentMarkedIds,
                  decorationSnapshot: currentDecSnapshot
                )
              )
            } catch FileProviderError.noSuchItem {
              // Never report an item deleted while it still has an active unresolved conflict
              // (such as `edit_vs_remote_delete`), which would race with the user's local edit.
              if !currentDecSnapshot.conflictedItemIDs.contains(itemId) {
                deletedIds.append(itemId)
              }
            } catch {
              // Skip this single failing lookup so all server changes still deliver;
              // revert this item's mark/decoration entry in the next anchor snapshot so it retries.
              if previousMarkedIds.contains(itemId) {
                nextAnchorMarkedIds.insert(itemId)
              } else {
                nextAnchorMarkedIds.remove(itemId)
              }
              if let prevSig = previousDecSignatures[itemId] {
                nextAnchorDecSignatures[itemId] = prevSig
              } else {
                nextAnchorDecSignatures.removeValue(forKey: itemId)
              }
            }
          }
        } else {
          // Preserve prior snapshots until the final change page so local changes are not skipped.
          nextAnchorMarkedIds = previousMarkedIds
          nextAnchorDecSignatures = previousDecSignatures
        }

        if !updatedItems.isEmpty {
          observerBox.value.didUpdate(updatedItems)
        }
        if !deletedIds.isEmpty {
          observerBox.value.didDeleteItems(
            withIdentifiers: deletedIds.map { NSFileProviderItemIdentifier(rawValue: $0) }
          )
        }
        let savedSnapshot = adapter.anchorSnapshotStore.save(
          markedItemIds: nextAnchorMarkedIds,
          decoratedItemSignatures: nextAnchorDecSignatures
        )
        let nextPayload = OutpostDriveSyncAnchorPayload(
          seq: changes.nextAnchor.seq,
          snapshotId: savedSnapshot.snapshotId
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
        adapter.refreshActiveShareLinksIfNeeded(force: false)
        let serverAnchor = try adapter.service.currentSyncAnchor()
        let markedIds = adapter.snapshotMarkedItemIDs()
        let decSigs = adapter.decorationResolver.decorationSignatures(from: adapter.snapshotDecorations())
        let savedSnapshot = adapter.anchorSnapshotStore.save(
          markedItemIds: markedIds,
          decoratedItemSignatures: decSigs
        )
        let payload = OutpostDriveSyncAnchorPayload(
          seq: serverAnchor.seq,
          snapshotId: savedSnapshot.snapshotId
        )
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
  public let layout: OutpostDriveAppGroupLayout?
  public let service: FileProviderService
  public let contentPolicyResolver: OutpostDriveContentPolicyResolver
  public let controlStateStore: ControlStateStore?
  public let conflictResolutionIntentStore: ConflictResolutionIntentStore?
  public let trashHoldStore: TrashHoldStore?
  public let shareLinkHandoffStore: ShareLinkHandoffStore?
  public let openUIRequestStore: OpenUIRequestStore?
  public let revocationCoordinator: DriveRevocationCoordinator?
  public let companionWaker: OutpostDriveCompanionWaking
  public let syncErrorTracker: OutpostDriveSyncErrorTracker
  public let activeShareTracker: OutpostDriveActiveShareTracker
  public let decorationResolver: OutpostDriveDecorationResolver
  public let anchorSnapshotStore: OutpostDriveAnchorSnapshotStore
  public let hooks: OutpostDriveAdapterHooks
  public let xpcServiceSource: OutpostDriveExtensionServiceSource

  private let shareLinkService: DriveShareLinkService?
  private let temporaryDirectoryProvider: @Sendable () throws -> URL
  private let workingSetSignaler: @Sendable () -> Void
  private let errorResolvedSignaler: @Sendable () -> Void
  private let onShareLinkHandoffEnqueued: (@Sendable (ShareLinkClipboardHandoffRecord) -> Void)?
  private let clock: @Sendable () -> Date
  private let configurationFailureError: Error?
  private let contentETagCache = PartialContentETagCache()
  private let activeProgresses = ActiveProgressRegistry()
  private let revocationGate: RevocationEnforcementGate
  private let workQueue: OperationQueue

  /// Required `NSFileProviderReplicatedExtension` convenience initializer using production
  /// `.drive` wiring (`StreamingTusFileProviderUploader`, custom PEM CA trust, App Group stores,
  /// conflict/Trash-hold stores, Copy Share Link XPC/wake, and closed-app revocation teardown).
  public convenience required init(domain: NSFileProviderDomain) {
    let resolvedConfig = OutpostDriveMacConfig.resolve()
    let built = Self.buildProductionComponents(
      domain: domain,
      config: resolvedConfig,
      bundle: .main,
      layoutOverride: nil,
      userDefaults: .standard,
      xpcHandler: nil,
      companionWaker: nil,
      hooks: .init()
    )
    self.init(
      validatedDomain: domain,
      config: resolvedConfig,
      layout: built.layout,
      service: built.service,
      availableOfflineMarksStore: built.marksStore,
      controlStateStore: built.controlStateStore,
      conflictResolutionIntentStore: built.conflictResolutionIntentStore,
      trashHoldStore: built.trashHoldStore,
      shareLinkHandoffStore: built.shareLinkHandoffStore,
      openUIRequestStore: built.openUIRequestStore,
      revocationCoordinator: built.revocationCoordinator,
      shareLinkService: built.shareLinkService,
      companionWaker: built.companionWaker,
      userDefaults: .standard,
      temporaryDirectoryProvider: built.temporaryDirectoryProvider,
      workingSetSignaler: built.workingSetSignaler,
      errorResolvedSignaler: built.errorResolvedSignaler,
      xpcHandler: built.xpcHandler,
      liveXPCHandler: built.liveXPCHandler,
      revocationBridge: built.revocationBridge,
      onShareLinkHandoffEnqueued: nil,
      hooks: .init(),
      clock: { Date() },
      configurationFailureError: built.configurationError,
      sweepStaleTempFilesOnInit: true
    )
  }

  /// Production factory allowing callers (`OutpostDriveFileProviderExtension` or tests)
  /// to construct a fully wired `.drive` adapter with optional layout/XPC/waker/hooks overrides.
  public static func makeProductionAdapter(
    domain: NSFileProviderDomain,
    config: OutpostDriveMacConfig = .resolve(),
    bundle: Bundle = .main,
    layoutOverride: OutpostDriveAppGroupLayout? = nil,
    userDefaults: UserDefaults = .standard,
    xpcHandler: (any OutpostDriveExtensionXPCProtocol)? = nil,
    companionWaker: OutpostDriveCompanionWaking? = nil,
    hooks: OutpostDriveAdapterHooks = .init()
  ) -> OutpostDriveReplicatedExtensionAdapter {
    let built = buildProductionComponents(
      domain: domain,
      config: config,
      bundle: bundle,
      layoutOverride: layoutOverride,
      userDefaults: userDefaults,
      xpcHandler: xpcHandler,
      companionWaker: companionWaker,
      hooks: hooks
    )
    return OutpostDriveReplicatedExtensionAdapter(
      validatedDomain: domain,
      config: config,
      layout: built.layout,
      service: built.service,
      availableOfflineMarksStore: built.marksStore,
      controlStateStore: built.controlStateStore,
      conflictResolutionIntentStore: built.conflictResolutionIntentStore,
      trashHoldStore: built.trashHoldStore,
      shareLinkHandoffStore: built.shareLinkHandoffStore,
      openUIRequestStore: built.openUIRequestStore,
      revocationCoordinator: built.revocationCoordinator,
      shareLinkService: built.shareLinkService,
      companionWaker: built.companionWaker,
      userDefaults: userDefaults,
      temporaryDirectoryProvider: built.temporaryDirectoryProvider,
      workingSetSignaler: built.workingSetSignaler,
      errorResolvedSignaler: built.errorResolvedSignaler,
      xpcHandler: built.xpcHandler,
      liveXPCHandler: built.liveXPCHandler,
      revocationBridge: built.revocationBridge,
      onShareLinkHandoffEnqueued: nil,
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
    layout: OutpostDriveAppGroupLayout? = nil,
    service: FileProviderService,
    availableOfflineMarksStore: AvailableOfflineMarksStore? = nil,
    controlStateStore: ControlStateStore? = nil,
    conflictResolutionIntentStore: ConflictResolutionIntentStore? = nil,
    trashHoldStore: TrashHoldStore? = nil,
    shareLinkHandoffStore: ShareLinkHandoffStore? = nil,
    openUIRequestStore: OpenUIRequestStore? = nil,
    revocationCoordinator: DriveRevocationCoordinator? = nil,
    shareLinkService: DriveShareLinkService? = nil,
    companionWaker: OutpostDriveCompanionWaking = SystemOutpostDriveCompanionWaker(),
    userDefaults: UserDefaults = .standard,
    temporaryDirectoryProvider: (@Sendable () throws -> URL)? = nil,
    workingSetSignaler: (@Sendable () -> Void)? = nil,
    errorResolvedSignaler: (@Sendable () -> Void)? = nil,
    xpcHandler: (any OutpostDriveExtensionXPCProtocol)? = nil,
    onShareLinkHandoffEnqueued: (@Sendable (ShareLinkClipboardHandoffRecord) -> Void)? = nil,
    hooks: OutpostDriveAdapterHooks = .init(),
    clock: @escaping @Sendable () -> Date = { Date() },
    configurationFailureError: Error? = nil
  ) throws {
    try OutpostDriveServiceValidator.validate(service)
    let resolvedMarks = availableOfflineMarksStore ?? layout.map { AvailableOfflineMarksStore(layout: $0) }
    let resolvedControl = controlStateStore ?? layout.map { ControlStateStore(layout: $0) }
    let resolvedIntents = conflictResolutionIntentStore ?? layout.map { ConflictResolutionIntentStore(layout: $0) }
    let resolvedTrashHolds = trashHoldStore ?? layout.map { TrashHoldStore(layout: $0) }
    let resolvedHandoffs = shareLinkHandoffStore ?? layout.map { ShareLinkHandoffStore(layout: $0) }
    let resolvedOpenUI = openUIRequestStore ?? layout.map { OpenUIRequestStore(layout: $0) }
    let resolvedShareService: DriveShareLinkService?
    if let shareLinkService {
      resolvedShareService = shareLinkService
    } else if let layout, let resolvedControl {
      let apiClient = DriveAuthenticatedHTTPClient(
        authStore: service.authStore,
        customCAStore: OutpostDriveCustomCAStore(layout: layout),
        controlStateStore: resolvedControl,
        protocolRevision: service.protocolRevision,
        httpClientOverride: service.httpClient,
        clock: clock
      )
      resolvedShareService = DriveShareLinkService(
        httpClient: apiClient,
        fileProviderStateStore: service.stateStore
      )
    } else {
      resolvedShareService = nil
    }

    let syncErrors = OutpostDriveSyncErrorTracker()
    let activeShares = OutpostDriveActiveShareTracker(trashHoldStore: resolvedTrashHolds, clock: clock)
    let liveXPC = (xpcHandler == nil) ? OutpostDriveExtensionXPCHandler(config: config) : nil
    let effectiveXPC: any OutpostDriveExtensionXPCProtocol = xpcHandler ?? liveXPC!

    self.domain = domain
    self.config = config
    self.layout = layout
    self.service = service
    self.contentPolicyResolver = OutpostDriveContentPolicyResolver(marksStore: resolvedMarks)
    self.controlStateStore = resolvedControl
    self.conflictResolutionIntentStore = resolvedIntents
    self.trashHoldStore = resolvedTrashHolds
    self.shareLinkHandoffStore = resolvedHandoffs
    self.openUIRequestStore = resolvedOpenUI
    self.revocationCoordinator = revocationCoordinator
    self.companionWaker = companionWaker
    self.syncErrorTracker = syncErrors
    self.activeShareTracker = activeShares
    self.decorationResolver = OutpostDriveDecorationResolver(
      config: config,
      conflictHandoffStore: service.conflictHandoffStore,
      trashHoldStore: resolvedTrashHolds,
      syncErrorTracker: syncErrors,
      activeShareTracker: activeShares
    )
    self.anchorSnapshotStore = OutpostDriveAnchorSnapshotStore(layout: layout)
    self.shareLinkService = resolvedShareService
    self.hooks = hooks
    self.clock = clock
    self.revocationGate = RevocationEnforcementGate(clock: clock)
    self.configurationFailureError = configurationFailureError
    self.temporaryDirectoryProvider = temporaryDirectoryProvider ?? Self.defaultTemporaryDirectoryProvider(config: config)
    self.workingSetSignaler = workingSetSignaler ?? Self.defaultWorkingSetSignaler(config: config)
    self.errorResolvedSignaler = errorResolvedSignaler ?? Self.defaultErrorResolvedSignaler(config: config)
    self.onShareLinkHandoffEnqueued = onShareLinkHandoffEnqueued
    self.xpcServiceSource = OutpostDriveExtensionServiceSource(
      config: config,
      handler: effectiveXPC
    )
    let queue = OperationQueue()
    queue.name = "com.tumbleweedlabs.outpost.drive.file-provider.worker"
    queue.qualityOfService = .userInitiated
    queue.maxConcurrentOperationCount = Self.maxConcurrentOperations
    self.workQueue = queue
    super.init()
    liveXPC?.attach(adapter: self)
    OutpostDriveIndexerGuards.configureNonMaterializingProcessNames(in: userDefaults)
    clearCompatibilityPauseIfResolved()
    enforcePendingRevocationOnInitIfPresent()
  }

  private init(
    validatedDomain domain: NSFileProviderDomain,
    config: OutpostDriveMacConfig,
    layout: OutpostDriveAppGroupLayout?,
    service: FileProviderService,
    availableOfflineMarksStore: AvailableOfflineMarksStore?,
    controlStateStore: ControlStateStore?,
    conflictResolutionIntentStore: ConflictResolutionIntentStore?,
    trashHoldStore: TrashHoldStore?,
    shareLinkHandoffStore: ShareLinkHandoffStore?,
    openUIRequestStore: OpenUIRequestStore?,
    revocationCoordinator: DriveRevocationCoordinator?,
    shareLinkService: DriveShareLinkService?,
    companionWaker: OutpostDriveCompanionWaking,
    userDefaults: UserDefaults,
    temporaryDirectoryProvider: @escaping @Sendable () throws -> URL,
    workingSetSignaler: @escaping @Sendable () -> Void,
    errorResolvedSignaler: @escaping @Sendable () -> Void,
    xpcHandler: any OutpostDriveExtensionXPCProtocol,
    liveXPCHandler: OutpostDriveExtensionXPCHandler?,
    revocationBridge: WeakAdapterRevocationBridge?,
    onShareLinkHandoffEnqueued: (@Sendable (ShareLinkClipboardHandoffRecord) -> Void)?,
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
    let syncErrors = OutpostDriveSyncErrorTracker()
    let activeShares = OutpostDriveActiveShareTracker(trashHoldStore: trashHoldStore, clock: clock)

    self.domain = domain
    self.config = config
    self.layout = layout
    self.service = service
    self.contentPolicyResolver = OutpostDriveContentPolicyResolver(marksStore: availableOfflineMarksStore)
    self.controlStateStore = controlStateStore
    self.conflictResolutionIntentStore = conflictResolutionIntentStore
    self.trashHoldStore = trashHoldStore
    self.shareLinkHandoffStore = shareLinkHandoffStore
    self.openUIRequestStore = openUIRequestStore
    self.revocationCoordinator = revocationCoordinator
    self.companionWaker = companionWaker
    self.syncErrorTracker = syncErrors
    self.activeShareTracker = activeShares
    self.decorationResolver = OutpostDriveDecorationResolver(
      config: config,
      conflictHandoffStore: service.conflictHandoffStore,
      trashHoldStore: trashHoldStore,
      syncErrorTracker: syncErrors,
      activeShareTracker: activeShares
    )
    self.anchorSnapshotStore = OutpostDriveAnchorSnapshotStore(layout: layout)
    self.shareLinkService = shareLinkService
    self.hooks = hooks
    self.clock = clock
    self.revocationGate = RevocationEnforcementGate(clock: clock)
    self.configurationFailureError = configurationFailureError
    self.temporaryDirectoryProvider = temporaryDirectoryProvider
    self.workingSetSignaler = workingSetSignaler
    self.errorResolvedSignaler = errorResolvedSignaler
    self.onShareLinkHandoffEnqueued = onShareLinkHandoffEnqueued
    self.xpcServiceSource = OutpostDriveExtensionServiceSource(config: config, handler: xpcHandler)
    let queue = OperationQueue()
    queue.name = "com.tumbleweedlabs.outpost.drive.file-provider.worker"
    queue.qualityOfService = .userInitiated
    queue.maxConcurrentOperationCount = Self.maxConcurrentOperations
    self.workQueue = queue
    super.init()
    liveXPCHandler?.attach(adapter: self)
    revocationBridge?.attach(self)
    OutpostDriveIndexerGuards.configureNonMaterializingProcessNames(in: userDefaults)
    clearCompatibilityPauseIfResolved()
    enforcePendingRevocationOnInitIfPresent()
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

  /// Lifts an automatic `.compatibility` pause once either:
  /// 1. The running extension's `protocolRevision` meets or exceeds `serverMinProtocolRevision`, OR
  /// 2. `compatibilityState` has already resolved out of `.appTooOld` (e.g. app SSE or `/api/v1/meta`
  ///    reconnected first while a `.compatibility` pause was still persisted).
  ///
  /// Strictly preserves manual pauses (`pausedBy != .compatibility`), and signals
  /// `NSFileProviderError(.cannotSynchronize)` resolved + `.workingSet` refresh so sync resumes automatically.
  public func clearCompatibilityPauseIfResolved() {
    guard let controlStateStore,
          let doc = controlStateStore.load(),
          doc.pauseState.isPaused,
          doc.pauseState.pausedBy == .compatibility else {
      return
    }
    let now = OutpostISO8601.format(clock())
    if let compat = doc.compatibilityState, compat.status == .appTooOld {
      guard let minRev = compat.serverMinProtocolRevision,
            service.protocolRevision >= minRev else {
        return
      }
      try? controlStateStore.setCompatibility(nil, now: now)
    }
    try? controlStateStore.setPaused(false, by: .compatibility, reason: nil, now: now)
    errorResolvedSignaler()
    if !controlStateStore.isLocked() {
      workingSetSignaler()
    }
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
        syncErrorTracker.clearError(forItemId: coreId)
        completeConflictResolutionIntentIfReady(forItemId: coreId)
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
        syncErrorTracker.clearError(forItemId: coreId)
        if outcome.retrievedRange.location == 0,
           outcome.retrievedRange.length >= (outcome.item.documentSize ?? 0) {
          completeConflictResolutionIntentIfReady(forItemId: coreId)
        }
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
    let templateIdentifier = itemTemplate.itemIdentifier
    let filename = itemTemplate.filename
    let contentType = itemTemplate.contentType
    let symlinkTargetPath = itemTemplate.symlinkTargetPath ?? nil
    let mayAlreadyExist = options.contains(.mayAlreadyExist)
    let deletionConflicted = options.contains(.deletionConflicted)
    let pendingLocalFields = OutpostDriveFileTypePolicy.localOnlyPendingFields(from: fields)
    let gate = OnceGate()
    let completionBox = SendableBox(completionHandler)

    // Structurally enforce Apple's data-safety invariant: NEVER return `(nil, ..., nil)`
    // from `createItem`, which tells `fileproviderd` to delete the local source file/folder —
    // EXCEPT when explicitly honoring a user-approved `Keep the server's` resolution for an
    // `edit_vs_remote_delete` (`deletionConflicted`) item whose server copy was deleted.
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
    let completeConfirmedRemoteDeletion: @Sendable (@escaping @Sendable () -> Void) -> Void = {
      [activeProgresses] onDelivered in
      activeProgresses.unregister(regId)
      _ = gate.runOnce {
        onDelivered()
        completionBox.value(nil, [], false, nil)
      }
    }
    let completeWithDeliveryHook: @Sendable (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?, @escaping @Sendable () -> Void) -> Void = {
      [activeProgresses] item, pending, shouldFetch, error, onDelivered in
      activeProgresses.unregister(regId)
      _ = gate.runOnce {
        onDelivered()
        completionBox.value(item, pending, shouldFetch, error)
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
        // Conflict resolution intent on deletion-conflicted or colliding re-import createItem:
        // if Keep the server's / Keep both wrote a matching intent with `shouldFetchContent`,
        // verify the incoming local bytes still match the resolved conflict SHA (so newer edits
        // are NEVER replaced!), then return the server item with `shouldFetchContent = true`.
        if !isFolder, (mayAlreadyExist || deletionConflicted) {
          let candidateId = deletionConflicted ? mapIdentifierToCore(templateIdentifier) : nil
          if let candidateId,
             let intent = applicableConflictResolutionIntent(forItemId: candidateId, incomingContentsURL: url),
             intent.shouldFetchContent
          {
            do {
              let serverMeta = try service.fetchItem(identifier: candidateId)
              if progress.isCancelled || gate.isCompleted {
                complete(nil, [], false, CocoaError(.userCancelled))
                return
              }
              clearActiveNonHoldConflicts(forItemId: candidateId)
              contentETagCache.remove(itemId: candidateId)
              syncErrorTracker.clearError(forItemId: candidateId)
              if progress.totalUnitCount > 0 {
                progress.completedUnitCount = progress.totalUnitCount
              }
              let providerItem = makeProviderItem(metadata: serverMeta)
              completeWithDeliveryHook(providerItem, [], true, nil) { [self] in
                markConflictResolutionIntentApplied(intent)
              }
              return
            } catch FileProviderError.noSuchItem {
              clearActiveNonHoldConflicts(forItemId: candidateId)
              contentETagCache.remove(itemId: candidateId)
              syncErrorTracker.clearError(forItemId: candidateId)
              if progress.totalUnitCount > 0 {
                progress.completedUnitCount = progress.totalUnitCount
              }
              completeConfirmedRemoteDeletion { [self] in
                markConflictResolutionIntentCompleted(intent)
              }
              return
            }
          }
          if mayAlreadyExist,
             let matched = try findExistingItemByName(parentIdentifier: parentId, filename: filename)
          {
            if let intent = applicableConflictResolutionIntent(forItemId: matched.itemIdentifier, incomingContentsURL: url),
               intent.shouldFetchContent
            {
              if progress.isCancelled || gate.isCompleted {
                complete(nil, [], false, CocoaError(.userCancelled))
                return
              }
              clearActiveNonHoldConflicts(forItemId: matched.itemIdentifier)
              contentETagCache.remove(itemId: matched.itemIdentifier)
              syncErrorTracker.clearError(forItemId: matched.itemIdentifier)
              if progress.totalUnitCount > 0 {
                progress.completedUnitCount = progress.totalUnitCount
              }
              let providerItem = makeProviderItem(metadata: matched)
              completeWithDeliveryHook(providerItem, [], true, nil) { [self] in
                markConflictResolutionIntentApplied(intent)
              }
              return
            }
            // Re-import recovery: when `mayAlreadyExist` is set for a regular file without local
            // contents (`url == nil`), match the existing remote item by parent + case-insensitive
            // filename so re-imported dataless items reconnect cleanly instead of getting stuck.
            if url == nil {
              if progress.totalUnitCount > 0 {
                progress.completedUnitCount = progress.totalUnitCount
              }
              complete(makeProviderItem(metadata: matched), pendingLocalFields, false, nil)
              return
            }
          }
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
        syncErrorTracker.clearError(forItemId: outcome.item.itemIdentifier)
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
    let completeWithDeliveryHook: @Sendable (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?, @escaping @Sendable () -> Void) -> Void = {
      [activeProgresses] updated, pending, shouldFetch, error, onDelivered in
      activeProgresses.unregister(regId)
      _ = gate.runOnce {
        onDelivered()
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

      // Honor frozen conflict resolution intents (`Keep the server's` / `Keep both`)
      // BEFORE attempting to upload stale local edits:
      // 1. Verify incoming local bytes still match `expectedLocalContentSha256` (when present)
      //    so newer local edits made AFTER the user clicked resolve are NEVER overwritten!
      // 2. Never drop `.contents` for a structural (`shouldFetchContent == false`) Keep-server
      //    intent (rename/move/trash): if `.contents` arrived, discard the stale structural
      //    intent and run the normal upload & 412 flow.
      // 3. Clear any active non-hold conflict envelopes for `coreId` (preventing stale badges
      //    from a racing in-flight upload) and mark applied/completed strictly on delivery.
      if let intent = applicableConflictResolutionIntent(
        forItemId: coreId,
        incomingContentsURL: contentsChanged ? newContents : nil
      ) {
        if intent.shouldFetchContent {
          do {
            let serverMeta = try service.fetchItem(identifier: coreId)
            if progress.isCancelled || gate.isCompleted {
              complete(nil, [], false, CocoaError(.userCancelled))
              return
            }
            clearActiveNonHoldConflicts(forItemId: coreId)
            contentETagCache.remove(itemId: coreId)
            syncErrorTracker.clearError(forItemId: coreId)
            if progress.totalUnitCount > 0 {
              progress.completedUnitCount = progress.totalUnitCount
            }
            let providerItem = makeProviderItem(metadata: serverMeta)
            completeWithDeliveryHook(providerItem, [], true, nil) { [self] in
              markConflictResolutionIntentApplied(intent)
            }
            return
          } catch FileProviderError.noSuchItem {
            // Server deleted the item (`edit_vs_remote_delete`) and user chose Keep the server's:
            // returning `(nil, [], false, nil)` from `modifyItem` applies the remote deletion cleanly.
            clearActiveNonHoldConflicts(forItemId: coreId)
            contentETagCache.remove(itemId: coreId)
            syncErrorTracker.clearError(forItemId: coreId)
            if progress.totalUnitCount > 0 {
              progress.completedUnitCount = progress.totalUnitCount
            }
            completeWithDeliveryHook(nil, [], false, nil) { [self] in
              markConflictResolutionIntentCompleted(intent)
            }
            return
          } catch {
            // Preserve `.pending` intent across transient/offline errors so `fileproviderd` retries cleanly.
            complete(nil, [], false, translateAndHandleError(error))
            return
          }
        } else if intent.strategy == .keepServer {
          if contentsChanged {
            // Never swallow a later content edit behind a structural (rename/move/trash) Keep-server intent!
            removeStaleConflictResolutionIntent(forItemId: coreId)
          } else {
            do {
              let serverMeta = try service.fetchItem(identifier: coreId)
              if progress.isCancelled || gate.isCompleted {
                complete(nil, [], false, CocoaError(.userCancelled))
                return
              }
              clearActiveNonHoldConflicts(forItemId: coreId)
              contentETagCache.remove(itemId: coreId)
              syncErrorTracker.clearError(forItemId: coreId)
              if progress.totalUnitCount > 0 {
                progress.completedUnitCount = progress.totalUnitCount
              }
              let providerItem = makeProviderItem(metadata: serverMeta)
              completeWithDeliveryHook(providerItem, [], false, nil) { [self] in
                markConflictResolutionIntentCompleted(intent)
              }
              return
            } catch FileProviderError.noSuchItem {
              clearActiveNonHoldConflicts(forItemId: coreId)
              contentETagCache.remove(itemId: coreId)
              syncErrorTracker.clearError(forItemId: coreId)
              if progress.totalUnitCount > 0 {
                progress.completedUnitCount = progress.totalUnitCount
              }
              completeWithDeliveryHook(nil, [], false, nil) { [self] in
                markConflictResolutionIntentCompleted(intent)
              }
              return
            } catch {
              complete(nil, [], false, translateAndHandleError(error))
              return
            }
          }
        }
      }

      // Pure local-only metadata edits (Finder tags, xattrs, lastUsedDate, favoriteRank,
      // fileSystemFlags, typeAndCreator, or timestamps alone) succeed immediately as a metadata
      // no-op returning `stillPendingFields == changedFields` (macOS 12+ preserves them locally
      // without overwriting or retrying, and zero bytes are uploaded).
      if OutpostDriveFileTypePolicy.isLocalMetadataOnlyChange(changedFields) {
        let cached = service.stateStore.cachedItem(for: coreId)
        let decSnapshot = snapshotDecorations()
        let noOpItem = OutpostDriveFileProviderItem.metadataNoOpItem(
          basedOn: itemBox.value,
          baseVersion: versionBox.value,
          cachedRecord: cached,
          writeEnabled: service.isWriteEnabled(),
          contentPolicy: resolveContentPolicy(forItemIdentifier: coreId),
          decorations: decorationResolver.decorations(forItemIdentifier: coreId, snapshot: decSnapshot)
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
        syncErrorTracker.clearError(forItemId: coreId)
        if progress.totalUnitCount > 0 {
          progress.completedUnitCount = progress.totalUnitCount
        }
        let shouldFetch = hooks.shouldFetchContentOnModify?(outcome.item.itemIdentifier) ?? false
        complete(makeProviderItem(metadata: outcome.item), pendingLocalFields, shouldFetch, nil)
      } catch {
        recordPerItemSyncErrorIfApplicable(error, itemId: coreId)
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
        // Honor a pending Keep-server conflict resolution intent for a `trashConflict`
        // so `deleteItem` cancels the deletion cleanly and restores the server item
        // instead of leaving the intent pending forever (Finding 1).
        if let pendingIntent = conflictResolutionIntentStore?.intent(
          forItemId: coreId,
          forAccount: currentAccountKey()
        ), pendingIntent.state == .pending,
           pendingIntent.strategy == .keepServer,
           !pendingIntent.shouldFetchContent
        {
          do {
            let serverMeta = try service.fetchItem(identifier: coreId)
            clearActiveNonHoldConflicts(forItemId: coreId)
            syncErrorTracker.clearError(forItemId: coreId)
            markConflictResolutionIntentCompleted(pendingIntent)
            let rejected = NSError.fileProviderErrorForRejectedDeletion(
              of: makeProviderItem(metadata: serverMeta)
            )
            progress.completedUnitCount = 1
            complete(rejected)
            return
          } catch FileProviderError.noSuchItem {
            clearActiveNonHoldConflicts(forItemId: coreId)
            contentETagCache.remove(itemId: coreId)
            syncErrorTracker.clearError(forItemId: coreId)
            markConflictResolutionIntentCompleted(pendingIntent)
            progress.completedUnitCount = 1
            complete(nil)
            return
          }
        }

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
        syncErrorTracker.clearError(forItemId: coreId)
        activeShareTracker.markItemUnshared(coreId)
        progress.completedUnitCount = 1
        complete(nil)
      } catch let fpError as FileProviderError {
        if case .activeShareLinkHold(let activeCount, let holdId, _) = fpError {
          if activeCount > 0 {
            activeShareTracker.markItemShared(coreId)
          }
          notifyCompanionAppForTrashHold(itemId: coreId)
          hooks.onTrashHoldStaged?(coreId, holdId, activeCount)
        } else {
          recordPerItemSyncErrorIfApplicable(fpError, itemId: coreId)
        }
        complete(translateAndHandleError(fpError))
      } catch {
        recordPerItemSyncErrorIfApplicable(error, itemId: coreId)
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
    let progress = Progress(totalUnitCount: 1)
    completionHandler([xpcServiceSource], nil)
    progress.completedUnitCount = 1
    return progress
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

    guard actionIdentifier.rawValue == config.copyShareLinkActionIdentifier else {
      let error = NSError(
        domain: NSCocoaErrorDomain,
        code: NSFeatureUnsupportedError,
        userInfo: [NSLocalizedDescriptionKey: "Custom action '\(actionIdentifier.rawValue)' is not supported."]
      )
      completionHandler(error)
      return Progress(totalUnitCount: 1)
    }

    let progress = Progress(totalUnitCount: 1)
    let regId = activeProgresses.register(progress)
    let gate = OnceGate()
    let completionBox = SendableBox(completionHandler)
    let complete: @Sendable (Error?) -> Void = { [activeProgresses] error in
      activeProgresses.unregister(regId)
      _ = gate.runOnce {
        completionBox.value(error)
      }
    }

    guard itemIdentifiers.count == 1, let targetIdentifier = itemIdentifiers.first else {
      let error = NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.cannotSynchronize.rawValue,
        userInfo: [NSLocalizedDescriptionKey: "Select a single file or folder to copy a Share Link."]
      )
      complete(error)
      return progress
    }

    if let sentinelErr = rejectSpecialIdentifier(targetIdentifier, allowRoot: false) {
      complete(sentinelErr)
      return progress
    }

    if let lockErr = preflightLockError() {
      complete(lockErr)
      return progress
    }

    if let compatOrConfigErr = preflightConfigurationOrCompatibilityError() {
      complete(compatOrConfigErr)
      return progress
    }

    guard let shareLinkService, let shareLinkHandoffStore else {
      let error = NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.cannotSynchronize.rawValue,
        userInfo: [NSLocalizedDescriptionKey: "Share Link hand-off storage is unavailable in this extension configuration."]
      )
      complete(error)
      return progress
    }

    let coreId = mapIdentifierToCore(targetIdentifier)
    let executor = OutpostDriveCopyShareLinkActionExecutor(
      config: config,
      shareLinkService: shareLinkService,
      shareLinkHandoffStore: shareLinkHandoffStore,
      activeShareTracker: activeShareTracker,
      companionWaker: companionWaker,
      itemNameLookup: { [service] id in
        service.stateStore.cachedItem(for: id)?.name
      },
      onHandoffEnqueued: onShareLinkHandoffEnqueued,
      onWorkingSetSignal: workingSetSignaler,
      onAuthRevoked: { [weak self] action in
        self?.enforceRevocation(action: action, reason: "copy_share_link_revoked")
      },
      onAppTooOld: { [weak self] minRev, message in
        self?.recordAppTooOldPausedState(
          minProtocolRevision: minRev,
          serverVersion: nil,
          message: message
        )
      },
      clock: clock
    )

    let task = Task {
      let error = await executor.execute(forItemId: coreId)
      if progress.isCancelled || gate.isCompleted {
        complete(CocoaError(.userCancelled))
        return
      }
      progress.completedUnitCount = 1
      complete(error)
    }

    progress.cancellationHandler = {
      task.cancel()
      complete(CocoaError(.userCancelled))
    }

    return progress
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
    switch service.authStore.readPendingRevocationMarkerStatus() {
    case .present(let pending):
      enforceRevocation(action: pending.action, reason: pending.message ?? pending.errorCode)
    case .corrupted, .none:
      if revocationCoordinator?.pendingUnconfirmedRevocation() != nil {
        revocationGate.triggerPendingIfNeeded(coordinator: revocationCoordinator)
      }
    }
  }

  private func enforcePendingRevocationOnInitIfPresent() {
    switch service.authStore.readPendingRevocationMarkerStatus() {
    case .present(let pending):
      enforceRevocation(action: pending.action, reason: pending.message ?? pending.errorCode)
    case .corrupted:
      revocationGate.markBlocked(true)
    case .none:
      if revocationCoordinator?.pendingUnconfirmedRevocation() != nil {
        revocationGate.triggerPendingIfNeeded(coordinator: revocationCoordinator)
      }
    }
  }

  /// Immediately enforces `notAuthenticated` in memory and executes the standalone
  /// `DriveRevocationCoordinator` teardown asynchronously (never deadlocking `fileproviderd`).
  public func enforceRevocation(action: DriveRevocationAction, reason: String?) {
    revocationGate.triggerConfirmed(
      action: action,
      reason: reason,
      coordinator: revocationCoordinator
    )
    hooks.onAuthRevoked?(action)
  }

  /// Deterministic test/coordination seam awaiting any in-flight closed-app revocation teardown.
  @discardableResult
  public func waitForActiveRevocationTeardown() async -> DriveRevocationOutcome? {
    await revocationGate.waitForActiveTeardown()
  }

  /// Returns an applicable conflict resolution intent for `itemId` ONLY when:
  /// - `state == .pending`, OR (`state == .appliedByExtension` with matching local SHA replay after crash/cancel), AND
  /// - if `shouldFetchContent == true`, `expectedLocalContentSha256` is nil OR matches the incoming file's SHA-256.
  /// If a newer local edit (different SHA-256) arrives after the user resolved an earlier version,
  /// the stale intent is removed so the newer edit is NEVER replaced or lost (Finding 3).
  private func applicableConflictResolutionIntent(
    forItemId itemId: String,
    incomingContentsURL: URL?
  ) -> ConflictResolutionIntent? {
    let account = currentAccountKey()
    guard let intent = conflictResolutionIntentStore?.intent(
      forItemId: itemId,
      forAccount: account
    ) else {
      return nil
    }

    switch intent.state {
    case .pending:
      break
    case .appliedByExtension:
      // Allow replaying an `.appliedByExtension` intent ONLY when `expectedLocalContentSha256`
      // is recorded and matches the exact incoming bytes (e.g. crash/cancel between modifyItem
      // and fetchContents). Without a recorded SHA, never re-apply an already-applied intent.
      guard intent.shouldFetchContent,
            let expectedSha = intent.expectedLocalContentSha256,
            !expectedSha.isEmpty,
            let incomingContentsURL,
            let incomingSha = OutpostDriveFileTypePolicy.dataForkSHA256Hex(at: incomingContentsURL),
            incomingSha == expectedSha else {
        return nil
      }
      return intent
    case .completed, .failed:
      return nil
    }

    if intent.shouldFetchContent,
       let expectedSha = intent.expectedLocalContentSha256,
       !expectedSha.isEmpty,
       let incomingContentsURL
    {
      guard let incomingSha = OutpostDriveFileTypePolicy.dataForkSHA256Hex(at: incomingContentsURL),
            incomingSha == expectedSha else {
        // User saved a newer local version after clicking Keep the server's / Keep both:
        // drop the stale resolution intent and let normal upload / 412 conflict handling protect it!
        removeStaleConflictResolutionIntent(forItemId: itemId)
        return nil
      }
    }
    return intent
  }

  private func removeStaleConflictResolutionIntent(forItemId itemId: String) {
    try? conflictResolutionIntentStore?.removeIntent(
      itemId: itemId,
      forAccount: currentAccountKey(),
      now: OutpostISO8601.format(clock())
    )
  }

  private func clearActiveNonHoldConflicts(forItemId itemId: String) {
    let account = currentAccountKey()
    let envelopes = service.conflictHandoffStore.listConflictEnvelopes(
      forItemId: itemId,
      instanceUrl: account?.instanceUrl,
      userId: account?.userId
    )
    for env in envelopes where env.conflictKind != .trashImpactHold {
      _ = try? service.conflictHandoffStore.removeConflict(conflictId: env.conflictId)
    }
  }

  private func markConflictResolutionIntentApplied(_ intent: ConflictResolutionIntent) {
    _ = try? conflictResolutionIntentStore?.markApplied(
      itemId: intent.itemId,
      intentId: intent.intentId,
      forAccount: currentAccountKey(),
      now: OutpostISO8601.format(clock())
    )
  }

  private func markConflictResolutionIntentCompleted(_ intent: ConflictResolutionIntent) {
    _ = try? conflictResolutionIntentStore?.markCompleted(
      itemId: intent.itemId,
      intentId: intent.intentId,
      forAccount: currentAccountKey(),
      now: OutpostISO8601.format(clock())
    )
  }

  /// Transitions `.appliedByExtension -> .completed` once `fetchContents` finishes replacing
  /// local disk bytes. NEVER consumes `.pending` intents before `modifyItem` applies them (Finding 9).
  private func completeConflictResolutionIntentIfReady(forItemId itemId: String) {
    guard let intent = conflictResolutionIntentStore?.intent(
      forItemId: itemId,
      forAccount: currentAccountKey()
    ), intent.state == .appliedByExtension,
       intent.shouldFetchContent else {
      return
    }
    markConflictResolutionIntentCompleted(intent)
  }

  private func recordPerItemSyncErrorIfApplicable(_ error: Error, itemId: String) {
    guard let fpError = error as? FileProviderError else {
      let nsErr = error as NSError
      if nsErr.domain == NSCocoaErrorDomain && nsErr.code == NSUserCancelledError {
        return
      }
      if FileProviderInstanceURLResolver.isOfflineOrNetworkError(error) {
        return
      }
      syncErrorTracker.recordError(forItemId: itemId, reason: error.localizedDescription)
      workingSetSignaler()
      return
    }

    switch fpError {
    case .notAuthenticated,
         .serverUnreachable,
         .offlineMutationNotSupported,
         .syncAnchorExpired,
         .appTooOld,
         .activeShareLinkHold,
         .versionConflict,
         .filenameCollision,
         .noSuchItem:
      return
    case .cannotSynchronize(_, let conflictId):
      if conflictId != nil {
        // Genuine conflict uses the Conflict badge (strictly higher priority than Sync Error).
        return
      }
      syncErrorTracker.recordError(forItemId: itemId, reason: fpError.localizedDescription)
      workingSetSignaler()
    case .httpError(let statusCode, _, _):
      if statusCode == 401 || statusCode == 408 || statusCode == 429 || statusCode >= 500 {
        return
      }
      syncErrorTracker.recordError(forItemId: itemId, reason: fpError.localizedDescription)
      workingSetSignaler()
    case .readOnlyServer, .insufficientQuota, .invalidName, .invalidOperation, .jobFailed, .localIOError, .configurationError, .versionNoLongerAvailable:
      syncErrorTracker.recordError(forItemId: itemId, reason: fpError.localizedDescription)
      workingSetSignaler()
    }
  }

  private func notifyCompanionAppForTrashHold(itemId: String) {
    let requestId = UUID().uuidString.lowercased()
    let now = OutpostISO8601.format(clock())
    try? openUIRequestStore?.writeRequest(
      OpenUIRequest(
        requestId: requestId,
        tab: .conflicts,
        itemId: itemId,
        requestedAt: now
      )
    )
    guard let wakeURL = OutpostDriveCustomURL.openUIURL(
      scheme: config.urlScheme,
      tab: .conflicts,
      requestId: requestId,
      itemId: itemId
    ) else {
      return
    }
    let waker = companionWaker
    Task {
      _ = await waker.wakeCompanionApp(url: wakeURL)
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

  func snapshotDecorations() -> OutpostDriveDecorationSnapshot {
    decorationResolver.snapshot(forAccount: currentAccountKey())
  }

  func refreshActiveShareLinksIfNeeded(force: Bool) {
    activeShareTracker.refreshIfNeeded(
      service: service,
      account: currentAccountKey(),
      force: force
    )
  }

  func resolveContentPolicy(forItemIdentifier itemIdentifier: String) -> NSFileProviderContentPolicy {
    contentPolicyResolver.contentPolicy(
      forItemIdentifier: itemIdentifier,
      forAccount: currentAccountKey()
    )
  }

  func makeProviderItem(
    metadata: FileProviderItemMetadata,
    markedItemIDs: Set<String>? = nil,
    decorationSnapshot: OutpostDriveDecorationSnapshot? = nil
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
    let effectiveDecSnapshot = decorationSnapshot ?? snapshotDecorations()
    let decorations = decorationResolver.decorations(
      forItemIdentifier: metadata.itemIdentifier,
      snapshot: effectiveDecSnapshot
    )
    let suffix = hooks.metadataVersionSuffix?(metadata)
    return OutpostDriveFileProviderItem(
      metadata: metadata,
      contentPolicy: policy,
      decorations: decorations,
      metadataVersionSuffix: suffix
    )
  }

  func preflightLockError() -> NSError? {
    // Always inspect durable revocation markers FIRST (even if already locked or blocked)
    // so an incomplete teardown retries automatically AND a `.wipe` upgrades a `.locked` account!
    switch service.authStore.readPendingRevocationMarkerStatus() {
    case .present(let pending):
      if !revocationGate.isRunning {
        enforceRevocation(action: pending.action, reason: pending.message ?? pending.errorCode)
      }
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.notAuthenticated.rawValue,
        userInfo: [NSLocalizedDescriptionKey: "Outpost Drive session was revoked (\(pending.action.rawValue))."]
      )
    case .corrupted(let detail):
      revocationGate.markBlocked(true)
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.cannotSynchronize.rawValue,
        userInfo: [NSLocalizedDescriptionKey: detail]
      )
    case .none:
      if revocationCoordinator?.pendingUnconfirmedRevocation() != nil {
        if !revocationGate.isRunning {
          revocationGate.triggerPendingIfNeeded(coordinator: revocationCoordinator)
        }
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.notAuthenticated.rawValue,
          userInfo: [NSLocalizedDescriptionKey: "Verifying Outpost Drive sign-in status."]
        )
      }
    }
    if controlStateStore?.isLocked() == true {
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.notAuthenticated.rawValue,
        userInfo: [NSLocalizedDescriptionKey: "Outpost Drive is locked pending re-sign-in."]
      )
    }
    if revocationGate.isBlocked {
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.notAuthenticated.rawValue,
        userInfo: [NSLocalizedDescriptionKey: "Outpost Drive session was revoked."]
      )
    }
    return nil
  }

  func preflightConfigurationOrCompatibilityError() -> NSError? {
    if let configurationFailureError {
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.cannotSynchronize.rawValue,
        userInfo: [NSLocalizedDescriptionKey: "Outpost Drive configuration error: \(configurationFailureError.localizedDescription)"]
      )
    }
    if let compat = controlStateStore?.load()?.compatibilityState,
       compat.status == .appTooOld {
      let msg = (compat.message?.isEmpty == false)
        ? compat.message!
        : "Update Outpost Drive to connect to this Outpost server."
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.cannotSynchronize.rawValue,
        userInfo: [NSLocalizedDescriptionKey: msg]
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
    clearCompatibilityPauseIfResolved()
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
    if case FileProviderError.notAuthenticated = error {
      notifyPendingRevocationIfPresent()
    } else if case FileProviderError.appTooOld(let minRev, let serverVersion, let message) = error {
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

  // MARK: - Live Restricted XPC Handlers

  func handleXPCPing() -> XPCExtensionPingResponse {
    let appGroupReadable: Bool
    if let layout {
      appGroupReadable = OutpostAppGroupProbe.probe(directoryURL: layout.rootDirectoryURL).ok
    } else {
      appGroupReadable = false
    }
    let now = OutpostISO8601.format(clock())
    let pendingCount = shareLinkHandoffStore?.pendingRecords(asOf: now).count ?? 0
    let isPaused = controlStateStore?.isPaused() ?? false
    return XPCExtensionPingResponse(
      ok: configurationFailureError == nil && appGroupReadable && !domain.supportsSyncingTrash,
      extensionBundleId: config.extensionBundleID,
      domainIdentifier: domain.identifier.rawValue,
      supportsSyncingTrash: domain.supportsSyncingTrash,
      isPaused: isPaused,
      appGroupReadable: appGroupReadable,
      pendingShareLinkHandoffs: pendingCount
    )
  }

  func handleXPCNotifyControlStateChanged() -> XPCSimpleAck {
    clearCompatibilityPauseIfResolved()
    activeShareTracker.invalidateCache()
    revocationGate.resetDeferredThrottle()
    notifyPendingRevocationIfPresent()
    if !revocationGate.isBlocked && controlStateStore?.isLocked() != true {
      workingSetSignaler()
    }
    return XPCSimpleAck(ok: true, message: "control_state_reloaded")
  }

  func handleXPCDrainPendingShareLinkHandoffs() -> XPCShareLinkHandoffBatch {
    let now = OutpostISO8601.format(clock())
    let pending = shareLinkHandoffStore?.pendingRecords(asOf: now) ?? []
    return XPCShareLinkHandoffBatch(records: pending)
  }

  func handleXPCFetchDiagnostics() -> XPCExtensionDiagnosticsResponse {
    var errors: [String] = []
    if let configurationFailureError {
      errors.append(configurationFailureError.localizedDescription)
    }
    let appGroupOk: Bool
    if let layout {
      let probe = OutpostAppGroupProbe.probe(directoryURL: layout.rootDirectoryURL)
      appGroupOk = probe.ok
      if !probe.ok {
        errors.append(probe.message)
      }
    } else {
      appGroupOk = false
      errors.append("App Group container layout is unavailable.")
    }

    let keychainOk: Bool
    switch service.authStore.readCredentials() {
    case .ok, .empty:
      keychainOk = true
    case .temporarilyUnavailable(_, let msg), .configurationError(_, let msg), .unreadable(_, let msg):
      keychainOk = false
      errors.append(msg)
    }

    if domain.supportsSyncingTrash {
      errors.append("NSFileProviderDomain.supportsSyncingTrash is true (must be false).")
    }

    let ok = appGroupOk && keychainOk && !domain.supportsSyncingTrash && configurationFailureError == nil
    return XPCExtensionDiagnosticsResponse(
      ok: ok,
      appGroupOk: appGroupOk,
      keychainOk: keychainOk,
      supportsSyncingTrash: domain.supportsSyncingTrash,
      lastError: errors.isEmpty ? nil : errors.joined(separator: "; ")
    )
  }

  func handleXPCTriggerRevocationCheck(reason: String) async -> XPCSimpleAck {
    guard let revocationCoordinator else {
      return XPCSimpleAck(ok: false, message: "revocation_coordinator_unavailable")
    }
    if case .corrupted(let detail) = service.authStore.readPendingRevocationMarkerStatus() {
      revocationGate.markBlocked(true)
      return XPCSimpleAck(ok: false, message: detail)
    }

    // Route ALL XPC revocation checks through `revocationGate` so concurrent File Provider
    // callbacks remain blocked while confirmation/teardown executes (Finding 13).
    let authStore = service.authStore
    let protocolRev = service.protocolRevision
    let hooksCopy = hooks
    let outcome = await revocationGate.runGatedCheck {
      switch authStore.readPendingRevocationMarkerStatus() {
      case .present(let pending):
        let res = await revocationCoordinator.executeConfirmedTeardown(
          action: pending.action,
          reason: pending.message ?? reason
        )
        hooksCopy.onAuthRevoked?(pending.action)
        return res
      case .corrupted(let detail):
        return .failed(detail)
      case .none:
        if revocationCoordinator.pendingUnconfirmedRevocation() != nil,
           let res = await revocationCoordinator.executePendingRevocationIfNeeded() {
          return res
        }
        let trimmedReason = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveReason = trimmedReason.isEmpty ? "xpc_revocation_check" : trimmedReason
        return await revocationCoordinator.handleOnlineAuthRevoked(
          reason: effectiveReason,
          protocolRevision: protocolRev
        )
      }
    }
    guard let outcome else {
      return XPCSimpleAck(ok: true, message: "already_signed_out")
    }
    return Self.ackForRevocationOutcome(outcome)
  }

  func handleXPCRequestCredentialTokenForCLI() -> XPCCredentialFallbackResponse {
    switch service.authStore.readPendingRevocationMarkerStatus() {
    case .present(let pending):
      if !revocationGate.isRunning {
        enforceRevocation(action: pending.action, reason: pending.message ?? pending.errorCode)
      }
      return XPCCredentialFallbackResponse(
        ok: false,
        errorCode: "revoked_\(pending.action.rawValue)",
        message: "Outpost Drive session was revoked (\(pending.action.rawValue))."
      )
    case .corrupted(let detail):
      revocationGate.markBlocked(true)
      return XPCCredentialFallbackResponse(
        ok: false,
        errorCode: "revocation_marker_corrupted",
        message: detail
      )
    case .none:
      // Match `preflightLockError()` so CLI never receives a token during an unconfirmed
      // online revocation (Finding 12).
      if revocationCoordinator?.pendingUnconfirmedRevocation() != nil {
        if !revocationGate.isRunning {
          revocationGate.triggerPendingIfNeeded(coordinator: revocationCoordinator)
        }
        return XPCCredentialFallbackResponse(
          ok: false,
          errorCode: "revocation_pending",
          message: "Verifying Outpost Drive sign-in status."
        )
      }
    }
    if controlStateStore?.isLocked() == true {
      return XPCCredentialFallbackResponse(
        ok: false,
        errorCode: "account_locked",
        message: "Outpost Drive is locked pending re-sign-in."
      )
    }
    if revocationGate.isBlocked {
      return XPCCredentialFallbackResponse(
        ok: false,
        errorCode: "revoked",
        message: "Outpost Drive session was revoked."
      )
    }

    let tokenOutcome = FileProviderAuthHelper.acquireAccessToken(
      authStore: service.authStore,
      now: clock(),
      protocolRevision: service.protocolRevision
    )
    switch tokenOutcome {
    case .ready(let ctx):
      let familyId: String?
      if case .ok(let record) = service.authStore.readCredentials() {
        familyId = record.familyId
      } else {
        familyId = service.authStore.getSignInMarker().familyId
      }
      return XPCCredentialFallbackResponse(
        ok: true,
        instanceUrl: ctx.instanceUrl,
        accessToken: ctx.accessToken,
        userId: ctx.userId,
        familyId: familyId
      )
    case .unauthenticated:
      return XPCCredentialFallbackResponse(
        ok: false,
        errorCode: "signed_out",
        message: "No active Outpost Drive session."
      )
    case .revoked(let action):
      enforceRevocation(action: action, reason: "cli_token_refresh_revoked")
      return XPCCredentialFallbackResponse(
        ok: false,
        errorCode: "revoked_\(action.rawValue)",
        message: "Outpost Drive session was revoked (\(action.rawValue))."
      )
    case .appTooOld(let minRev, let serverVersion):
      let msg = "Update Outpost Drive to connect to this Outpost server."
      recordAppTooOldPausedState(
        minProtocolRevision: minRev,
        serverVersion: serverVersion,
        message: msg
      )
      return XPCCredentialFallbackResponse(
        ok: false,
        errorCode: "app_too_old",
        message: msg
      )
    case .transientFailure(let message):
      return XPCCredentialFallbackResponse(
        ok: false,
        errorCode: "transient_error",
        message: message
      )
    case .configurationError(let message):
      return XPCCredentialFallbackResponse(
        ok: false,
        errorCode: "configuration_error",
        message: message
      )
    }
  }

  private static func ackForRevocationOutcome(_ outcome: DriveRevocationOutcome) -> XPCSimpleAck {
    switch outcome {
    case .wiped:
      return XPCSimpleAck(ok: true, message: "wiped")
    case .locked:
      return XPCSimpleAck(ok: true, message: "locked")
    case .tokenStillValid:
      return XPCSimpleAck(ok: true, message: "token_still_valid")
    case .alreadySignedOut:
      return XPCSimpleAck(ok: true, message: "already_signed_out")
    case .deferredAppTooOld:
      return XPCSimpleAck(ok: false, message: "deferred_app_too_old")
    case .deferredTransientError(let msg):
      return XPCSimpleAck(ok: false, message: "deferred_transient_error: \(msg)")
    case .failed(let msg):
      return XPCSimpleAck(ok: false, message: "failed: \(msg)")
    }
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
    let layout: OutpostDriveAppGroupLayout?
    let service: FileProviderService
    let marksStore: AvailableOfflineMarksStore?
    let controlStateStore: ControlStateStore?
    let conflictResolutionIntentStore: ConflictResolutionIntentStore?
    let trashHoldStore: TrashHoldStore?
    let shareLinkHandoffStore: ShareLinkHandoffStore?
    let openUIRequestStore: OpenUIRequestStore?
    let revocationCoordinator: DriveRevocationCoordinator?
    let shareLinkService: DriveShareLinkService?
    let companionWaker: OutpostDriveCompanionWaking
    let temporaryDirectoryProvider: @Sendable () throws -> URL
    let workingSetSignaler: @Sendable () -> Void
    let errorResolvedSignaler: @Sendable () -> Void
    let xpcHandler: any OutpostDriveExtensionXPCProtocol
    let liveXPCHandler: OutpostDriveExtensionXPCHandler?
    let revocationBridge: WeakAdapterRevocationBridge
    let configurationError: Error?
  }

  private static func buildProductionComponents(
    domain: NSFileProviderDomain,
    config: OutpostDriveMacConfig,
    bundle: Bundle,
    layoutOverride: OutpostDriveAppGroupLayout?,
    userDefaults: UserDefaults,
    xpcHandler: (any OutpostDriveExtensionXPCProtocol)?,
    companionWaker: OutpostDriveCompanionWaking?,
    hooks: OutpostDriveAdapterHooks
  ) -> ProductionComponents {
    let resolvedLayout = layoutOverride
      ?? OutpostDriveAppGroupLayout.resolve(appGroupID: config.appGroupID)

    var sessionFactory: OutpostURLSessionFactoring = OutpostURLSessionFactory()
    var configurationError: Error?
    if let resolvedLayout {
      let caStore = OutpostDriveCustomCAStore(layout: resolvedLayout)
      do {
        _ = try caStore.loadTrustConfiguration()
        sessionFactory = DynamicCustomCASessionFactory(customCAStore: caStore)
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

    let workingSetSignaler = defaultWorkingSetSignaler(config: config)
    let revocationBridge = WeakAdapterRevocationBridge(fallbackHook: hooks.onAuthRevoked)
    let service = FileProviderService(
      authStore: authStore,
      httpClient: httpClient,
      stateStore: stateStore,
      conflictHandoffStore: conflictStore,
      trashHoldCoordinator: trashHoldCoordinator,
      backgroundUploader: streamingTusUploader,
      profile: .drive,
      onParentRefreshNeeded: { _ in
        workingSetSignaler()
      },
      onAuthRevoked: { action in
        revocationBridge.handle(action)
      }
    )

    let marksStore = resolvedLayout.map { AvailableOfflineMarksStore(layout: $0) }
    let controlStateStore = resolvedLayout.map { ControlStateStore(layout: $0) }
    let conflictResolutionIntentStore = resolvedLayout.map { ConflictResolutionIntentStore(layout: $0) }
    let trashHoldStore = resolvedLayout.map { TrashHoldStore(layout: $0) }
    let shareLinkHandoffStore = resolvedLayout.map { ShareLinkHandoffStore(layout: $0) }
    let openUIRequestStore = resolvedLayout.map { OpenUIRequestStore(layout: $0) }

    let revocationCoordinator: DriveRevocationCoordinator?
    let shareLinkService: DriveShareLinkService?
    if let resolvedLayout, let controlStateStore {
      let domainController = DriveDomainLifecycleController(config: config)
      revocationCoordinator = DriveRevocationCoordinator(
        layout: resolvedLayout,
        authStore: authStore,
        domainController: domainController,
        controlStateStore: controlStateStore,
        availableOfflineMarksStore: marksStore,
        trashHoldStore: trashHoldStore,
        conflictResolutionIntentStore: conflictResolutionIntentStore,
        shareLinkHandoffStore: shareLinkHandoffStore,
        openUIRequestStore: openUIRequestStore,
        conflictHandoffStore: conflictStore,
        fileProviderStateStore: stateStore
      )
      let apiClient = DriveAuthenticatedHTTPClient(
        authStore: authStore,
        customCAStore: OutpostDriveCustomCAStore(layout: resolvedLayout),
        controlStateStore: controlStateStore,
        domainController: domainController,
        protocolRevision: service.protocolRevision,
        httpClientOverride: httpClient,
        sessionFactoryOverride: sessionFactory
      )
      shareLinkService = DriveShareLinkService(
        httpClient: apiClient,
        fileProviderStateStore: stateStore,
        domainController: domainController
      )
    } else {
      revocationCoordinator = nil
      shareLinkService = nil
    }

    let liveXPCHandler = (xpcHandler == nil) ? OutpostDriveExtensionXPCHandler(config: config) : nil
    let resolvedXPCHandler: any OutpostDriveExtensionXPCProtocol = xpcHandler ?? liveXPCHandler!

    return ProductionComponents(
      layout: resolvedLayout,
      service: service,
      marksStore: marksStore,
      controlStateStore: controlStateStore,
      conflictResolutionIntentStore: conflictResolutionIntentStore,
      trashHoldStore: trashHoldStore,
      shareLinkHandoffStore: shareLinkHandoffStore,
      openUIRequestStore: openUIRequestStore,
      revocationCoordinator: revocationCoordinator,
      shareLinkService: shareLinkService,
      companionWaker: companionWaker ?? SystemOutpostDriveCompanionWaker(),
      temporaryDirectoryProvider: defaultTemporaryDirectoryProvider(config: config),
      workingSetSignaler: workingSetSignaler,
      errorResolvedSignaler: defaultErrorResolvedSignaler(config: config),
      xpcHandler: resolvedXPCHandler,
      liveXPCHandler: liveXPCHandler,
      revocationBridge: revocationBridge,
      configurationError: configurationError
    )
  }

  private static func defaultWorkingSetSignaler(
    config: OutpostDriveMacConfig
  ) -> @Sendable () -> Void {
    {
      let safeDomain = OutpostDriveDomainFactory.makeDomain(config: config)
      NSFileProviderManager(for: safeDomain)?.signalEnumerator(for: .workingSet) { _ in }
    }
  }

  private static func defaultErrorResolvedSignaler(
    config: OutpostDriveMacConfig
  ) -> @Sendable () -> Void {
    {
      let safeDomain = OutpostDriveDomainFactory.makeDomain(config: config)
      NSFileProviderManager(for: safeDomain)?.signalErrorResolved(
        NSFileProviderError(.cannotSynchronize)
      ) { _ in }
    }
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
