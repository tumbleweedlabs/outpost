import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore

#if canImport(AppKit)
import AppKit
#endif

// MARK: - Companion App Wake Seam (Spike #1346 Verified)

/// Injectable seam for waking the closed companion menu-bar app from sandboxed `.appex`
/// using the spike-verified custom URL scheme strategy (`drive/macos/README.md` row 5a).
public protocol OutpostDriveCompanionWaking: Sendable {
  func wakeCompanionApp(url: URL) async -> Result<Void, Error>
}

/// Production companion waker using `NSWorkspace.shared.open(_:configuration:completionHandler:)`
/// with `activates = false` and `addsToRecentItems = false` (verified from sandboxed `.appex`
/// under `APPLICATION_EXTENSION_API_ONLY: YES` in spike #1346).
public struct SystemOutpostDriveCompanionWaker: OutpostDriveCompanionWaking {
  public init() {}

  public func wakeCompanionApp(url: URL) async -> Result<Void, Error> {
    #if canImport(AppKit)
    if NSClassFromString("XCTestCase") != nil
      || ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
    {
      return .failure(
        NSError(
          domain: NSCocoaErrorDomain,
          code: NSFileNoSuchFileError,
          userInfo: [
            NSLocalizedDescriptionKey: "Companion app wake is suppressed during XCTest runs."
          ]
        )
      )
    }
    return await withCheckedContinuation { continuation in
      let openConfig = NSWorkspace.OpenConfiguration()
      openConfig.activates = false
      openConfig.addsToRecentItems = false
      NSWorkspace.shared.open(url, configuration: openConfig) { _, error in
        if let error {
          continuation.resume(returning: .failure(error))
        } else {
          continuation.resume(returning: .success(()))
        }
      }
    }
    #else
    return .failure(
      NSError(
        domain: NSCocoaErrorDomain,
        code: NSFeatureUnsupportedError,
        userInfo: [NSLocalizedDescriptionKey: "Companion app wake is unavailable on this platform."]
      )
    )
    #endif
  }
}

/// Deterministic no-op waker useful when testing fallback behavior without launching apps.
public struct FailingOutpostDriveCompanionWaker: OutpostDriveCompanionWaking {
  public let error: NSError

  public init(
    message: String = "LaunchServices could not open Outpost Drive."
  ) {
    self.error = NSError(
      domain: NSCocoaErrorDomain,
      code: NSFileNoSuchFileError,
      userInfo: [NSLocalizedDescriptionKey: message]
    )
  }

  public func wakeCompanionApp(url: URL) async -> Result<Void, Error> {
    .failure(error)
  }
}

// MARK: - Copy Share Link Custom Action Executor

/// Executes Finder's `Copy Share Link` `NSFileProviderCustomAction`:
/// 1. Reuses an existing active copyable `Share Link` (or creates a new one via `POST /api/v1/shares`).
/// 2. Writes the canonical `ShareLinkClipboardHandoffRecord` into the App Group
///    `ShareLinkHandoffStore` FIRST so the companion app always receives it even if closed.
/// 3. Marks the item as actively shared for Finder's `Sharing` label decoration and signals `.workingSet`.
/// 4. Notifies live XPC/connected companion observers and wakes the companion app via
///    `outpost-drive://copy-share-link?handoff_id=<id>`, surfacing a clear user-facing
///    fallback message (without leaking the bearer token URL) if wake-up is unavailable.
public struct OutpostDriveCopyShareLinkActionExecutor: Sendable {
  public static let handoffTTLSeconds: TimeInterval = 10 * 60

  public let config: OutpostDriveMacConfig
  public let shareLinkService: DriveShareLinkService
  public let shareLinkHandoffStore: ShareLinkHandoffStore
  public let activeShareTracker: OutpostDriveActiveShareTracker
  public let companionWaker: OutpostDriveCompanionWaking
  public let itemNameLookup: @Sendable (String) -> String?
  public let onHandoffEnqueued: (@Sendable (ShareLinkClipboardHandoffRecord) -> Void)?
  public let onWorkingSetSignal: (@Sendable () -> Void)?
  public let onAuthRevoked: (@Sendable (DriveRevocationAction) -> Void)?
  public let onAppTooOld: (@Sendable (_ minRev: Int?, _ message: String) -> Void)?
  public let clock: @Sendable () -> Date

  public init(
    config: OutpostDriveMacConfig,
    shareLinkService: DriveShareLinkService,
    shareLinkHandoffStore: ShareLinkHandoffStore,
    activeShareTracker: OutpostDriveActiveShareTracker,
    companionWaker: OutpostDriveCompanionWaking = SystemOutpostDriveCompanionWaker(),
    itemNameLookup: @escaping @Sendable (String) -> String? = { _ in nil },
    onHandoffEnqueued: (@Sendable (ShareLinkClipboardHandoffRecord) -> Void)? = nil,
    onWorkingSetSignal: (@Sendable () -> Void)? = nil,
    onAuthRevoked: (@Sendable (DriveRevocationAction) -> Void)? = nil,
    onAppTooOld: (@Sendable (_ minRev: Int?, _ message: String) -> Void)? = nil,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.config = config
    self.shareLinkService = shareLinkService
    self.shareLinkHandoffStore = shareLinkHandoffStore
    self.activeShareTracker = activeShareTracker
    self.companionWaker = companionWaker
    self.itemNameLookup = itemNameLookup
    self.onHandoffEnqueued = onHandoffEnqueued
    self.onWorkingSetSignal = onWorkingSetSignal
    self.onAuthRevoked = onAuthRevoked
    self.onAppTooOld = onAppTooOld
    self.clock = clock
  }

  public func execute(forItemId itemId: String) async -> Error? {
    do {
      let existingLinks = try await shareLinkService.listShareLinks(
        lifecycle: .current,
        itemId: itemId
      )
      let chosenLink: DriveShareLink
      let resolvedURL: String

      if let reusable = selectReusableActiveLink(from: existingLinks),
         let url = shareLinkService.copyableURL(for: reusable) {
        chosenLink = reusable
        resolvedURL = url
      } else {
        let created = try await shareLinkService.createShareLink(
          CreateDriveShareLinkRequest(
            itemId: itemId,
            idempotencyKey: UUID().uuidString.lowercased()
          )
        )
        guard let url = shareLinkService.copyableURL(for: created) else {
          return NSError(
            domain: NSFileProviderErrorDomain,
            code: NSFileProviderError.cannotSynchronize.rawValue,
            userInfo: [
              NSLocalizedDescriptionKey: "The Outpost server created a Share Link without a copyable URL.",
            ]
          )
        }
        chosenLink = created
        resolvedURL = url
      }

      let now = clock()
      let createdAt = OutpostISO8601.format(now)
      let expiresAt = OutpostISO8601.format(now.addingTimeInterval(Self.handoffTTLSeconds))
      let displayName = chosenLink.itemName
        ?? itemNameLookup(itemId)
        ?? itemId
      let handoffId = UUID().uuidString.lowercased()
      let record = ShareLinkClipboardHandoffRecord(
        handoffId: handoffId,
        itemId: itemId,
        itemName: displayName,
        shareId: chosenLink.id,
        shareUrl: resolvedURL,
        createdAt: createdAt,
        expiresAt: expiresAt,
        status: .pending
      )

      // 1. Write canonical hand-off record into App Group container FIRST so the
      //    companion app always receives it even if closed or wake-up races/fails.
      try shareLinkHandoffStore.enqueue(record, now: createdAt)

      // 2. Immediately update Finder's Sharing decoration state and signal `.workingSet`.
      activeShareTracker.markItemShared(itemId)
      onWorkingSetSignal?()

      // 3. Notify live XPC / connected companion observers.
      onHandoffEnqueued?(record)

      // 4. Wake the companion app via the spike-verified custom URL scheme.
      guard let wakeURL = OutpostDriveCustomURL.copyShareLinkURL(
        scheme: config.urlScheme,
        handoffId: handoffId
      ) else {
        return makeWakeFallbackError(itemName: displayName, underlyingError: nil)
      }

      let wakeResult = await companionWaker.wakeCompanionApp(url: wakeURL)
      switch wakeResult {
      case .success:
        return nil
      case .failure(let wakeError):
        // If a connected companion client already drained and delivered this handoff
        // via XPC/App Group watcher before wake returned, treat as success!
        if let stored = shareLinkHandoffStore.load()?.records.first(where: { $0.handoffId == handoffId }),
           stored.status == .delivered {
          return nil
        }
        return makeWakeFallbackError(itemName: displayName, underlyingError: wakeError)
      }
    } catch let shareError as DriveShareLinkError {
      return mapShareLinkError(shareError)
    } catch {
      return OutpostDriveErrorMapper.toNSError(error)
    }
  }

  private func selectReusableActiveLink(from links: [DriveShareLink]) -> DriveShareLink? {
    let copyableActive = links.filter { link in
      link.status == .active && shareLinkService.copyableURL(for: link) != nil
    }
    // Prefer an active link without a password first, then newest by createdAt.
    let sorted = copyableActive.sorted { lhs, rhs in
      if lhs.passwordProtected != rhs.passwordProtected {
        return !lhs.passwordProtected
      }
      let lDate = OutpostISO8601.parse(lhs.createdAt)
      let rDate = OutpostISO8601.parse(rhs.createdAt)
      if let lDate, let rDate, lDate != rDate {
        return lDate > rDate
      }
      if lhs.createdAt != rhs.createdAt {
        return lhs.createdAt > rhs.createdAt
      }
      return lhs.id > rhs.id
    }
    return sorted.first
  }

  private func makeWakeFallbackError(itemName: String, underlyingError: Error?) -> NSError {
    var userInfo: [String: Any] = [
      NSLocalizedDescriptionKey: "Share Link created for \"\(itemName)\", but Outpost Drive could not open automatically to copy it to your clipboard. Open Outpost Drive to copy the link automatically, or copy it from the Share Links tab.",
    ]
    if let underlyingError {
      userInfo[NSUnderlyingErrorKey] = underlyingError
    }
    return NSError(
      domain: NSFileProviderErrorDomain,
      code: NSFileProviderError.cannotSynchronize.rawValue,
      userInfo: userInfo
    )
  }

  private func mapShareLinkError(_ error: DriveShareLinkError) -> NSError {
    switch error {
    case .itemNotFound(let id):
      return NSError.fileProviderErrorForNonExistentItem(withIdentifier: NSFileProviderItemIdentifier(id))
    case .shareLinkNotFound:
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.noSuchItem.rawValue,
        userInfo: [NSLocalizedDescriptionKey: error.localizedDescription]
      )
    case .invalidInput:
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.cannotSynchronize.rawValue,
        userInfo: [NSLocalizedDescriptionKey: error.localizedDescription]
      )
    case .apiError(let apiErr):
      switch apiErr {
      case .unauthenticated:
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.notAuthenticated.rawValue,
          userInfo: [NSLocalizedDescriptionKey: apiErr.localizedDescription]
        )
      case .revoked(let action):
        onAuthRevoked?(action)
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.notAuthenticated.rawValue,
          userInfo: [NSLocalizedDescriptionKey: apiErr.localizedDescription]
        )
      case .appTooOld(let minRev, let msg):
        let resolvedMsg = msg ?? apiErr.localizedDescription
        onAppTooOld?(minRev, resolvedMsg)
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.cannotSynchronize.rawValue,
          userInfo: [NSLocalizedDescriptionKey: resolvedMsg]
        )
      case .networkError(let detail):
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.serverUnreachable.rawValue,
          userInfo: [NSLocalizedDescriptionKey: detail]
        )
      case .notFound:
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.noSuchItem.rawValue,
          userInfo: [NSLocalizedDescriptionKey: apiErr.localizedDescription]
        )
      case .sharingPaused, .versionConflict, .filenameCollision, .invalidInstanceURL, .httpError, .invalidResponse, .configurationError:
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.cannotSynchronize.rawValue,
          userInfo: [NSLocalizedDescriptionKey: apiErr.localizedDescription]
        )
      }
    }
  }
}

// MARK: - Live Restricted Extension XPC Handler

/// Production `OutpostDriveExtensionXPCProtocol` implementation exported over
/// restricted `NSFileProviderServicing` (`isRestricted = true`) to serve both:
/// - Companion app live hand-off acceleration & control-state reloads, and
/// - Bare `Contents/MacOS/outpost-drive` CLI diagnostics, Keychain verification,
///   and token delegation (`drive/macos/README.md`).
public final class OutpostDriveExtensionXPCHandler: NSObject, OutpostDriveExtensionXPCProtocol, @unchecked Sendable {
  private let lock = NSLock()
  private weak var adapter: OutpostDriveReplicatedExtensionAdapter?
  private let config: OutpostDriveMacConfig

  public init(config: OutpostDriveMacConfig = .resolve()) {
    self.config = config
    super.init()
  }

  func attach(adapter: OutpostDriveReplicatedExtensionAdapter) {
    lock.withLock {
      self.adapter = adapter
    }
  }

  private func currentAdapter() -> OutpostDriveReplicatedExtensionAdapter? {
    lock.withLock { adapter }
  }

  public func ping(reply: @escaping @Sendable (String) -> Void) {
    guard let adapter = currentAdapter() else {
      let response = XPCExtensionPingResponse(
        ok: false,
        extensionBundleId: config.extensionBundleID,
        domainIdentifier: config.domainIdentifier,
        supportsSyncingTrash: false,
        isPaused: false,
        appGroupReadable: false,
        pendingShareLinkHandoffs: 0
      )
      reply((try? OutpostDriveXPCCodec.encode(response)) ?? "{\"ok\":false}")
      return
    }
    let response = adapter.handleXPCPing()
    reply((try? OutpostDriveXPCCodec.encode(response)) ?? "{\"ok\":false}")
  }

  public func notifyControlStateChanged(reply: @escaping @Sendable (String) -> Void) {
    guard let adapter = currentAdapter() else {
      let ack = XPCSimpleAck(ok: false, message: "extension_adapter_unavailable")
      reply((try? OutpostDriveXPCCodec.encode(ack)) ?? "{\"ok\":false}")
      return
    }
    let ack = adapter.handleXPCNotifyControlStateChanged()
    reply((try? OutpostDriveXPCCodec.encode(ack)) ?? "{\"ok\":false}")
  }

  public func drainPendingShareLinkHandoffs(reply: @escaping @Sendable (String) -> Void) {
    guard let adapter = currentAdapter() else {
      let batch = XPCShareLinkHandoffBatch(records: [])
      reply((try? OutpostDriveXPCCodec.encode(batch)) ?? "{\"records\":[]}")
      return
    }
    let batch = adapter.handleXPCDrainPendingShareLinkHandoffs()
    reply((try? OutpostDriveXPCCodec.encode(batch)) ?? "{\"records\":[]}")
  }

  public func fetchDiagnostics(reply: @escaping @Sendable (String) -> Void) {
    guard let adapter = currentAdapter() else {
      let diag = XPCExtensionDiagnosticsResponse(
        ok: false,
        appGroupOk: false,
        keychainOk: false,
        supportsSyncingTrash: false,
        lastError: "Extension adapter is unavailable."
      )
      reply((try? OutpostDriveXPCCodec.encode(diag)) ?? "{\"ok\":false}")
      return
    }
    let diag = adapter.handleXPCFetchDiagnostics()
    reply((try? OutpostDriveXPCCodec.encode(diag)) ?? "{\"ok\":false}")
  }

  public func triggerRevocationCheck(reason: String, reply: @escaping @Sendable (String) -> Void) {
    guard let adapter = currentAdapter() else {
      let ack = XPCSimpleAck(ok: false, message: "extension_adapter_unavailable")
      reply((try? OutpostDriveXPCCodec.encode(ack)) ?? "{\"ok\":false}")
      return
    }
    Task {
      let ack = await adapter.handleXPCTriggerRevocationCheck(reason: reason)
      reply((try? OutpostDriveXPCCodec.encode(ack)) ?? "{\"ok\":false}")
    }
  }

  public func requestCredentialTokenForCLI(reply: @escaping @Sendable (String) -> Void) {
    guard let adapter = currentAdapter() else {
      let response = XPCCredentialFallbackResponse(
        ok: false,
        errorCode: "extension_unavailable",
        message: "Extension adapter is unavailable."
      )
      reply((try? OutpostDriveXPCCodec.encode(response)) ?? "{\"ok\":false}")
      return
    }
    adapter.enqueueWork {
      let response = adapter.handleXPCRequestCredentialTokenForCLI()
      reply((try? OutpostDriveXPCCodec.encode(response)) ?? "{\"ok\":false}")
    }
  }
}
