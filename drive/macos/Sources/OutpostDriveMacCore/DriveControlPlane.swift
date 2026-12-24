import Darwin
import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostFileProviderCore

// MARK: - Restricted Extension XPC Client Seam

public protocol DriveExtensionXPCClient: Sendable {
  func ping() async throws -> XPCExtensionPingResponse
  func notifyControlStateChanged() async throws -> XPCSimpleAck
  func drainPendingShareLinkHandoffs() async throws -> XPCShareLinkHandoffBatch
  func fetchDiagnostics() async throws -> XPCExtensionDiagnosticsResponse
  func triggerRevocationCheck(reason: String) async throws -> XPCSimpleAck
}

public extension DriveExtensionXPCClient {
  func drainPendingShareLinkHandoffs() async throws -> XPCShareLinkHandoffBatch {
    XPCShareLinkHandoffBatch(records: [])
  }
}

public enum DriveExtensionXPCError: Error, Equatable, LocalizedError, Sendable {
  case managerUnavailable
  case serviceUnavailable(String)
  case invalidReply(String)
  case connectionFailed(String)
  case timedOut(seconds: TimeInterval)

  public var errorDescription: String? {
    switch self {
    case .managerUnavailable:
      return "NSFileProviderManager is unavailable for the Outpost Drive domain."
    case .serviceUnavailable(let name):
      return "Restricted File Provider XPC service '\(name)' is unavailable."
    case .invalidReply(let detail):
      return "Invalid JSON reply from File Provider extension XPC: \(detail)"
    case .connectionFailed(let detail):
      return "File Provider extension XPC connection failed: \(detail)"
    case .timedOut(let seconds):
      return "File Provider extension XPC did not respond within \(String(format: "%.1f", seconds))s."
    }
  }
}

/// Production `NSFileProviderManager.service(named:for:)` XPC client targeting
/// `OutpostDriveFileProvider.appex`'s restricted `NSFileProviderServiceSource` with
/// bounded per-call deadlines so a hung extension never stalls CLI or UI commands.
public final class SystemDriveExtensionXPCClient: DriveExtensionXPCClient, @unchecked Sendable {
  public let config: OutpostDriveMacConfig
  public let timeoutSeconds: TimeInterval

  public init(
    config: OutpostDriveMacConfig = .resolve(),
    timeoutSeconds: TimeInterval = 5.0
  ) {
    self.config = config
    self.timeoutSeconds = max(0.5, timeoutSeconds)
  }

  public func ping() async throws -> XPCExtensionPingResponse {
    try await invokeXPC(XPCExtensionPingResponse.self) { proxy, reply in
      proxy.ping(reply: reply)
    }
  }

  public func notifyControlStateChanged() async throws -> XPCSimpleAck {
    try await invokeXPC(XPCSimpleAck.self) { proxy, reply in
      proxy.notifyControlStateChanged(reply: reply)
    }
  }

  public func drainPendingShareLinkHandoffs() async throws -> XPCShareLinkHandoffBatch {
    try await invokeXPC(XPCShareLinkHandoffBatch.self) { proxy, reply in
      proxy.drainPendingShareLinkHandoffs(reply: reply)
    }
  }

  public func fetchDiagnostics() async throws -> XPCExtensionDiagnosticsResponse {
    try await invokeXPC(XPCExtensionDiagnosticsResponse.self) { proxy, reply in
      proxy.fetchDiagnostics(reply: reply)
    }
  }

  public func triggerRevocationCheck(reason: String) async throws -> XPCSimpleAck {
    try await invokeXPC(XPCSimpleAck.self) { proxy, reply in
      proxy.triggerRevocationCheck(reason: reason, reply: reply)
    }
  }

  private func invokeXPC<Response: Decodable & Sendable>(
    _ responseType: Response.Type,
    call: @escaping @Sendable (OutpostDriveExtensionXPCProtocol, @escaping @Sendable (String) -> Void) -> Void
  ) async throws -> Response {
    let domain = DriveFileProviderDomainFactory.makeDomain(config: config)
    guard let manager = NSFileProviderManager(for: domain) else {
      throw DriveExtensionXPCError.managerUnavailable
    }
    let serviceName = NSFileProviderServiceName(config.xpcServiceName)
    let service: NSFileProviderService
    do {
      guard let found = try await manager.service(named: serviceName, for: .rootContainer) else {
        throw DriveExtensionXPCError.serviceUnavailable("\(config.xpcServiceName): service not exported")
      }
      service = found
    } catch let err as DriveExtensionXPCError {
      throw err
    } catch {
      throw DriveExtensionXPCError.serviceUnavailable("\(config.xpcServiceName): \(error.localizedDescription)")
    }

    let connection = try await service.fileProviderConnection()
    connection.remoteObjectInterface = OutpostDriveXPCInterface.makeExtensionInterface()
    connection.resume()
    defer { connection.invalidate() }

    let timeout = self.timeoutSeconds
    let rawJSON: String = try await withCheckedThrowingContinuation { continuation in
      let once = XPCOnceResume()
      let timer = DispatchSource.makeTimerSource(
        queue: DispatchQueue(label: "com.tumbleweedlabs.outpost.drive.xpc-timeout")
      )
      timer.schedule(deadline: .now() + timeout)
      timer.setEventHandler {
        timer.cancel()
        once.finish {
          connection.invalidate()
          continuation.resume(throwing: DriveExtensionXPCError.timedOut(seconds: timeout))
        }
      }
      timer.resume()

      guard let proxy = connection.remoteObjectProxyWithErrorHandler({ error in
        timer.cancel()
        once.finish {
          continuation.resume(throwing: DriveExtensionXPCError.connectionFailed(error.localizedDescription))
        }
      }) as? OutpostDriveExtensionXPCProtocol else {
        timer.cancel()
        once.finish {
          continuation.resume(throwing: DriveExtensionXPCError.connectionFailed("Remote proxy does not conform to OutpostDriveExtensionXPCProtocol"))
        }
        return
      }
      call(proxy) { json in
        timer.cancel()
        once.finish {
          continuation.resume(returning: json)
        }
      }
    }

    do {
      return try OutpostDriveXPCCodec.decode(responseType, from: rawJSON)
    } catch {
      throw DriveExtensionXPCError.invalidReply(error.localizedDescription)
    }
  }
}

private final class XPCOnceResume: @unchecked Sendable {
  private let lock = NSLock()
  private var done = false

  func finish(_ body: () -> Void) {
    let run = lock.withLock { () -> Bool in
      if done { return false }
      done = true
      return true
    }
    if run { body() }
  }
}

private final class StatusWatchState: @unchecked Sendable {
  private let lock = NSLock()
  private var lastDelivered: DriveStatusSnapshot?
  private var sources: [DispatchSourceFileSystemObject] = []
  private var triggerContinuation: AsyncStream<Void>.Continuation?
  private var consumerTask: Task<Void, Never>?

  func addSource(_ source: DispatchSourceFileSystemObject) {
    lock.withLock { sources.append(source) }
  }

  func setTrigger(_ continuation: AsyncStream<Void>.Continuation, consumer: Task<Void, Never>) {
    lock.withLock {
      triggerContinuation = continuation
      consumerTask = consumer
    }
  }

  func notifyChange() {
    let cont = lock.withLock { triggerContinuation }
    cont?.yield(())
  }

  func acceptSnapshotIfChanged(
    _ snapshot: DriveStatusSnapshot,
    isEqual: (DriveStatusSnapshot, DriveStatusSnapshot) -> Bool
  ) -> Bool {
    lock.withLock {
      if let prev = lastDelivered, isEqual(prev, snapshot) {
        return false
      }
      lastDelivered = snapshot
      return true
    }
  }

  func stopAll() {
    let (toCancelSources, cont, task) = lock.withLock {
      () -> ([DispatchSourceFileSystemObject], AsyncStream<Void>.Continuation?, Task<Void, Never>?) in
      let s = sources
      let c = triggerContinuation
      let t = consumerTask
      sources.removeAll()
      triggerContinuation = nil
      consumerTask = nil
      return (s, c, t)
    }
    cont?.finish()
    task?.cancel()
    for src in toCancelSources {
      src.cancel()
    }
  }
}

// MARK: - Control Plane Types

public enum DriveControlPlaneError: Error, Equatable, LocalizedError, Sendable {
  case signedOut
  case accountLocked
  case syncPaused
  case pathNotFound(String)

  public var errorDescription: String? {
    switch self {
    case .signedOut:
      return "Outpost Drive is signed out. Sign in first."
    case .accountLocked:
      return "Outpost Drive is locked pending re-sign-in."
    case .syncPaused:
      return "Sync is currently paused. Resume sync before running sync now."
    case .pathNotFound(let path):
      return "Path '\(path)' was not found in Outpost Drive."
    }
  }
}

public struct DriveSyncNowResult: Equatable, Sendable {
  public let signaledContainers: [String]
  public let stabilized: Bool
  public let completedAt: String

  public init(signaledContainers: [String], stabilized: Bool, completedAt: String) {
    self.signaledContainers = signaledContainers
    self.stabilized = stabilized
    self.completedAt = completedAt
  }
}

public struct DriveOpenUIResult: Equatable, Sendable {
  public let request: OpenUIRequest
  public let wakeURL: URL
  public let launchedApp: Bool

  public init(request: OpenUIRequest, wakeURL: URL, launchedApp: Bool) {
    self.request = request
    self.wakeURL = wakeURL
    self.launchedApp = launchedApp
  }
}

// MARK: - Shared Control Plane

/// Shared macOS Outpost Drive control plane consumed by both `OutpostDriveAppUI` and
/// `OutpostDriveCLICore` so UI and CLI remain thin callers over one tested engine:
/// - `pause` / `resume` (keeping revocation protection active while paused)
/// - `syncNow(path:waitForStabilization:)`
/// - combined `status()` snapshot + event-driven `watchStatus()` working even when the menu-bar app is closed
/// - `diagnostics()` (App Group, Data Protection Keychain, domain, extension XPC, custom CA, control state)
/// - `openUI(tab:itemId:)` tab signaling & companion app wake
public final class DriveControlPlane: @unchecked Sendable {
  public let config: OutpostDriveMacConfig
  public let layout: OutpostDriveAppGroupLayout
  public let authStore: OutpostAuthStoreCore
  public let customCAStore: OutpostDriveCustomCAStore
  public let domainController: DriveDomainLifecycleController
  public let controlStateStore: ControlStateStore
  public let statusSnapshotStore: StatusSnapshotStore
  public let diagnosticsSnapshotStore: DiagnosticsSnapshotStore
  public let openUIRequestStore: OpenUIRequestStore
  public let availableOfflineMarksStore: AvailableOfflineMarksStore
  public let trashHoldStore: TrashHoldStore
  public let conflictHandoffStore: FileProviderConflictHandoffStore
  public let fileProviderStateStore: FileProviderStateStore
  public let xpcClient: DriveExtensionXPCClient?
  public let urlOpener: DriveURLOpening
  public let appVersion: String

  private let sseConnectedProvider: (@Sendable () -> Bool)?
  private let reachabilityProvider: @Sendable () -> DriveNetworkReachability
  private let cacheStatusProvider: (@Sendable (OutpostDriveAccountKey?) async -> DriveCacheStatusSnapshot?)?
  private let updateNoticeProvider: (@Sendable () -> DriveUpdateNotice?)?
  private let clock: @Sendable () -> Date

  public init(
    config: OutpostDriveMacConfig = .resolve(),
    layout: OutpostDriveAppGroupLayout,
    authStore: OutpostAuthStoreCore,
    customCAStore: OutpostDriveCustomCAStore? = nil,
    domainController: DriveDomainLifecycleController,
    controlStateStore: ControlStateStore? = nil,
    statusSnapshotStore: StatusSnapshotStore? = nil,
    diagnosticsSnapshotStore: DiagnosticsSnapshotStore? = nil,
    openUIRequestStore: OpenUIRequestStore? = nil,
    availableOfflineMarksStore: AvailableOfflineMarksStore? = nil,
    trashHoldStore: TrashHoldStore? = nil,
    conflictHandoffStore: FileProviderConflictHandoffStore? = nil,
    fileProviderStateStore: FileProviderStateStore? = nil,
    xpcClient: DriveExtensionXPCClient? = nil,
    urlOpener: DriveURLOpening = SystemDriveURLOpener(),
    appVersion: String = "0.1.0",
    sseConnectedProvider: (@Sendable () -> Bool)? = nil,
    reachabilityProvider: @escaping @Sendable () -> DriveNetworkReachability = { .unknown },
    cacheStatusProvider: (@Sendable (OutpostDriveAccountKey?) async -> DriveCacheStatusSnapshot?)? = nil,
    updateNoticeProvider: (@Sendable () -> DriveUpdateNotice?)? = nil,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.config = config
    self.layout = layout
    self.authStore = authStore
    self.customCAStore = customCAStore ?? OutpostDriveCustomCAStore(layout: layout)
    self.domainController = domainController
    self.controlStateStore = controlStateStore ?? ControlStateStore(layout: layout)
    self.statusSnapshotStore = statusSnapshotStore ?? StatusSnapshotStore(layout: layout)
    self.diagnosticsSnapshotStore = diagnosticsSnapshotStore ?? DiagnosticsSnapshotStore(layout: layout)
    self.openUIRequestStore = openUIRequestStore ?? OpenUIRequestStore(layout: layout)
    self.availableOfflineMarksStore = availableOfflineMarksStore ?? AvailableOfflineMarksStore(layout: layout)
    self.trashHoldStore = trashHoldStore ?? TrashHoldStore(layout: layout)
    self.conflictHandoffStore = conflictHandoffStore ?? FileProviderConflictHandoffStore(
      rootDirectoryURL: layout.fileProviderConflictsDirectoryURL
    )
    self.fileProviderStateStore = fileProviderStateStore ?? FileProviderStateStore(
      rootDirectoryURL: layout.fileProviderStateDirectoryURL
    )
    self.xpcClient = xpcClient
    self.urlOpener = urlOpener
    self.appVersion = appVersion
    self.sseConnectedProvider = sseConnectedProvider
    self.reachabilityProvider = reachabilityProvider
    self.cacheStatusProvider = cacheStatusProvider
    self.updateNoticeProvider = updateNoticeProvider
    self.clock = clock
  }

  // MARK: - Pause / Resume

  /// Pauses file sync while keeping revocation protection (SSE `auth.revoked` and
  /// `PendingRevocationMarker` enforcement) fully active.
  @discardableResult
  public func pause(
    by actor: DriveActionActor,
    reason: String? = nil
  ) async throws -> DriveSyncPauseState {
    let now = OutpostISO8601.format(clock())
    try controlStateStore.setPaused(true, by: actor, reason: reason, now: now)
    _ = try? await xpcClient?.notifyControlStateChanged()
    _ = await status()
    return DriveSyncPauseState(isPaused: true, pausedAt: now, pausedBy: actor, reason: reason)
  }

  /// Resumes file sync, clears any throttled `.cannotSynchronize` pause error in `fileproviderd`,
  /// and immediately signals `.workingSet` so queued changes start syncing.
  @discardableResult
  public func resume(by actor: DriveActionActor) async throws -> DriveSyncPauseState {
    if controlStateStore.isLocked() {
      throw DriveControlPlaneError.accountLocked
    }
    let now = OutpostISO8601.format(clock())
    try controlStateStore.setPaused(false, by: actor, reason: nil, now: now)
    _ = try? await xpcClient?.notifyControlStateChanged()
    if isSignedIn() {
      try? await domainController.signalErrorResolved(NSFileProviderError(.cannotSynchronize))
      try? await domainController.signalWorkingSet()
    }
    _ = await status()
    return DriveSyncPauseState(isPaused: false, pausedAt: nil, pausedBy: nil, reason: nil)
  }

  /// Atomically clears `.appTooOld` and any automatic `.compatibility` pause (preserving
  /// manual pauses), notifies the running extension over XPC, and signals `.cannotSynchronize`
  /// resolved + `.workingSet` refresh so sync automatically resumes.
  @discardableResult
  public func resolveCompatibilityIfNeeded(
    nextCompatibility: DriveCompatibilityState? = nil,
    protocolRevision: Int = OutpostClientProfile.driveProtocolRevision
  ) async throws -> Bool {
    let now = OutpostISO8601.format(clock())
    let cleared = try controlStateStore.resolveCompatibilityIfNeeded(
      nextCompatibility: nextCompatibility,
      protocolRevision: protocolRevision,
      now: now
    )
    if cleared {
      _ = try? await xpcClient?.notifyControlStateChanged()
      if isSignedIn() && !controlStateStore.isLocked() {
        try? await domainController.signalErrorResolved(NSFileProviderError(.cannotSynchronize))
        if !controlStateStore.isPaused() {
          try? await domainController.signalWorkingSet()
        }
      }
      _ = await status()
    }
    return cleared
  }

  // MARK: - Sync Now

  /// Triggers an immediate File Provider sync pass for the whole Drive or a specific `path`.
  /// Throws `DriveControlPlaneError.pathNotFound` if a non-root `path` does not match any
  /// known Drive item.
  @discardableResult
  public func syncNow(
    path: String? = nil,
    waitForStabilization: Bool = false
  ) async throws -> DriveSyncNowResult {
    if controlStateStore.isLocked() {
      throw DriveControlPlaneError.accountLocked
    }
    guard isSignedIn() else {
      throw DriveControlPlaneError.signedOut
    }
    if controlStateStore.isPaused() {
      throw DriveControlPlaneError.syncPaused
    }

    var signaled: [String] = []
    if let rawPath = path?.trimmingCharacters(in: .whitespacesAndNewlines), !rawPath.isEmpty {
      guard let targetContainer = await resolveContainerIdentifier(forPath: rawPath) else {
        throw DriveControlPlaneError.pathNotFound(rawPath)
      }
      if targetContainer != .workingSet {
        try await domainController.signalContainer(targetContainer)
        signaled.append(targetContainer.rawValue)
      }
    }

    try await domainController.signalWorkingSet()
    signaled.append(NSFileProviderItemIdentifier.workingSet.rawValue)

    if waitForStabilization {
      try await domainController.waitForStabilization()
    }

    let now = OutpostISO8601.format(clock())
    // Record `lastSyncAt` only once stabilization actually completed (and clear stale errors).
    _ = await buildAndPersistStatus(
      overrideLastSyncAt: waitForStabilization ? now : nil,
      clearLastError: waitForStabilization
    )
    return DriveSyncNowResult(
      signaledContainers: signaled,
      stabilized: waitForStabilization,
      completedAt: now
    )
  }

  // MARK: - Combined Status & Event-Driven `--watch`

  /// Computes a fresh combined `DriveStatusSnapshot` from live App Group state, auth state,
  /// and domain state (working cleanly even when the menu-bar app is closed).
  public func status() async -> DriveStatusSnapshot {
    await buildAndPersistStatus(overrideLastSyncAt: nil, clearLastError: false)
  }

  /// Event-driven status stream (`outpost-drive status --watch`) backed by kernel
  /// `DispatchSource.makeFileSystemObjectSource` watches across App Group directories
  /// (including parent container, control-plane state, pending-saves, conflicts, and auth
  /// directories) with strictly serialized snapshot generation so an older snapshot can
  /// never arrive after a newer one (zero `sleep` polling; works even when the menu-bar app is closed).
  public func watchStatus() -> AsyncStream<DriveStatusSnapshot> {
    AsyncStream { continuation in
      let watchQueue = DispatchQueue(label: "com.tumbleweedlabs.outpost.drive.status-watch")
      let fm = FileManager.default
      try? fm.createDirectory(at: layout.rootDirectoryURL, withIntermediateDirectories: true)

      let state = StatusWatchState()

      // Strictly sequential consumer: coalesces bursts and guarantees newest snapshot last.
      var triggerCont: AsyncStream<Void>.Continuation?
      let triggerStream = AsyncStream<Void>(bufferingPolicy: .bufferingNewest(1)) { cont in
        triggerCont = cont
      }
      let consumer = Task { [weak self] in
        for await _ in triggerStream {
          guard let self, !Task.isCancelled else { break }
          let snapshot = await self.computeStatusSnapshot(overrideLastSyncAt: nil, clearLastError: false)
          let shouldYield = state.acceptSnapshotIfChanged(snapshot) { prev, next in
            Self.statusSemanticallyEqual(prev, next)
          }
          if shouldYield {
            continuation.yield(snapshot)
          }
        }
      }
      if let triggerCont {
        state.setTrigger(triggerCont, consumer: consumer)
      }

      // Watch the parent container AND all relevant subdirs (creating missing watch dirs isn't
      // required because watching `containerURL` catches newly created sibling subdirs too!).
      let watchedDirs = [
        layout.containerURL,
        layout.rootDirectoryURL,
        layout.fileProviderStateDirectoryURL,
        fileProviderStateStore.pendingSavesDirectoryURL,
        layout.fileProviderConflictsDirectoryURL,
        conflictHandoffStore.conflictsDirectoryURL,
        layout.authStoreDirectoryURL,
      ]
      var seenPaths = Set<String>()
      for dirURL in watchedDirs {
        let stdPath = dirURL.standardizedFileURL.path
        guard seenPaths.insert(stdPath).inserted, fm.fileExists(atPath: stdPath) else { continue }
        let fd = dirURL.withUnsafeFileSystemRepresentation { ptr -> Int32 in
          guard let ptr else { return -1 }
          return Darwin.open(ptr, O_EVTONLY)
        }
        guard fd >= 0 else { continue }
        let source = DispatchSource.makeFileSystemObjectSource(
          fileDescriptor: fd,
          eventMask: [.write, .rename, .extend, .attrib, .delete],
          queue: watchQueue
        )
        source.setEventHandler {
          state.notifyChange()
        }
        source.setCancelHandler {
          _ = Darwin.close(fd)
        }
        source.resume()
        state.addSource(source)
      }

      // Emit initial snapshot immediately.
      state.notifyChange()

      continuation.onTermination = { _ in
        state.stopAll()
      }
    }
  }

  // MARK: - Diagnostics

  /// Runs real diagnostics across App Group, Data Protection Keychain, File Provider domain,
  /// extension XPC health, custom CA validity, and control-state integrity.
  ///
  /// When invoked from the bare `Contents/MacOS/outpost-drive` CLI (which intentionally omits
  /// `keychain-access-groups` per Apple TN3125 / spike #1346 and sees `-34018` locally),
  /// falls back to the extension's `keychainOk` verification so healthy installs pass cleanly.
  public func diagnostics() async -> DriveDiagnosticsReport {
    var checks: [DiagnosticCheckItem] = []

    // 1. App Group real read/write probe.
    let appGroupProbe = OutpostAppGroupProbe.probe(directoryURL: layout.rootDirectoryURL)
    checks.append(
      DiagnosticCheckItem(
        name: "app_group",
        status: appGroupProbe.ok ? .pass : .fail,
        code: appGroupProbe.code,
        message: appGroupProbe.message
      )
    )

    // 2. Domain registration & `supportsSyncingTrash == false` invariant check.
    var observedSupportsSyncingTrash: Bool?
    var domainRegistered = false
    let domainCheck: DiagnosticCheckItem
    do {
      if let domain = try await domainController.inspectDomainStatus() {
        domainRegistered = true
        observedSupportsSyncingTrash = domain.supportsSyncingTrash
        if domain.supportsSyncingTrash {
          domainCheck = DiagnosticCheckItem(
            name: "domain",
            status: .fail,
            code: "supports_syncing_trash_enabled",
            message: "NSFileProviderDomain '\(domain.identifier)' has supportsSyncingTrash = true (must be false)."
          )
        } else if !domain.userEnabled {
          domainCheck = DiagnosticCheckItem(
            name: "domain",
            status: .warn,
            code: "domain_not_user_enabled",
            message: "Domain '\(domain.identifier)' is registered but not yet enabled in System Settings → Login Items & Extensions → File Providers."
          )
        } else if domain.isDisconnected {
          domainCheck = DiagnosticCheckItem(
            name: "domain",
            status: .warn,
            code: "domain_disconnected",
            message: "Domain '\(domain.identifier)' is currently disconnected."
          )
        } else {
          domainCheck = DiagnosticCheckItem(
            name: "domain",
            status: .pass,
            message: "Domain '\(domain.identifier)' is active with supportsSyncingTrash = false."
          )
        }
      } else {
        let signedIn = isSignedIn()
        domainCheck = DiagnosticCheckItem(
          name: "domain",
          status: signedIn ? .fail : .skipped,
          code: "domain_not_registered",
          message: signedIn
            ? "Signed in, but NSFileProviderDomain '\(config.domainIdentifier)' is not registered."
            : "No NSFileProviderDomain registered while signed out."
        )
      }
    } catch {
      domainCheck = DiagnosticCheckItem(
        name: "domain",
        status: .fail,
        code: "domain_query_failed",
        message: "Failed to query NSFileProviderManager domains: \(error.localizedDescription)"
      )
    }

    // 3. Extension restricted XPC health (queried before finalizing bare-CLI Keychain status).
    var extensionVerifiedKeychain = false
    let xpcCheck: DiagnosticCheckItem
    if let xpcClient {
      if !domainRegistered {
        xpcCheck = DiagnosticCheckItem(
          name: "extension_xpc",
          status: .skipped,
          code: "domain_not_registered",
          message: "Skipped extension XPC check because domain is not registered."
        )
      } else {
        do {
          let ping = try await xpcClient.ping()
          let diag = try await xpcClient.fetchDiagnostics()
          extensionVerifiedKeychain = diag.keychainOk
          if observedSupportsSyncingTrash == nil {
            observedSupportsSyncingTrash = diag.supportsSyncingTrash
          }
          if !ping.ok || !diag.ok || !diag.appGroupOk || !diag.keychainOk || diag.supportsSyncingTrash {
            xpcCheck = DiagnosticCheckItem(
              name: "extension_xpc",
              status: .fail,
              code: diag.supportsSyncingTrash ? "extension_trash_sync_enabled" : "extension_unhealthy",
              message: diag.lastError ?? "Extension reported unhealthy diagnostics (appGroup=\(diag.appGroupOk), keychain=\(diag.keychainOk), supportsSyncingTrash=\(diag.supportsSyncingTrash))."
            )
          } else {
            xpcCheck = DiagnosticCheckItem(
              name: "extension_xpc",
              status: .pass,
              message: "Restricted XPC responded from '\(ping.extensionBundleId)' (App Group & Keychain healthy, supportsSyncingTrash=false)."
            )
          }
        } catch {
          xpcCheck = DiagnosticCheckItem(
            name: "extension_xpc",
            status: .fail,
            code: "xpc_unreachable",
            message: error.localizedDescription
          )
        }
      }
    } else {
      xpcCheck = DiagnosticCheckItem(
        name: "extension_xpc",
        status: .skipped,
        code: "xpc_client_unconfigured",
        message: "Extension XPC client not configured."
      )
    }

    // 4. Data Protection Keychain health (with bare-CLI XPC fallback when extension verified Keychain).
    let credResult = authStore.readCredentials()
    switch credResult {
    case .ok:
      checks.append(
        DiagnosticCheckItem(
          name: "keychain",
          status: .pass,
          message: "Data Protection Keychain read succeeded (credentials present)."
        )
      )
    case .empty:
      checks.append(
        DiagnosticCheckItem(
          name: "keychain",
          status: .pass,
          code: "signed_out",
          message: "Data Protection Keychain accessible (no credentials stored)."
        )
      )
    case .temporarilyUnavailable(let code, let message):
      checks.append(
        DiagnosticCheckItem(
          name: "keychain",
          status: .warn,
          code: code,
          message: message
        )
      )
    case .configurationError(let code, let message):
      if code == "keychain_missing_entitlement" && extensionVerifiedKeychain {
        checks.append(
          DiagnosticCheckItem(
            name: "keychain",
            status: .pass,
            code: "verified_via_extension_xpc",
            message: "Direct Keychain unavailable in this CLI process (expected per TN3125); verified healthy via File Provider extension XPC."
          )
        )
      } else {
        checks.append(
          DiagnosticCheckItem(
            name: "keychain",
            status: .fail,
            code: code,
            message: message
          )
        )
      }
    case .unreadable(let code, let message):
      checks.append(
        DiagnosticCheckItem(
          name: "keychain",
          status: .fail,
          code: code,
          message: message
        )
      )
    }

    checks.append(domainCheck)
    checks.append(xpcCheck)

    // 5. Custom CA & Control State store integrity checks.
    switch customCAStore.readStatus() {
    case .missing:
      checks.append(
        DiagnosticCheckItem(
          name: "custom_ca",
          status: .pass,
          code: "system_default",
          message: "Using macOS system root trust store."
        )
      )
    case .present(let doc):
      do {
        _ = try OutpostTLSTrustConfiguration(pemString: doc.pem)
        checks.append(
          DiagnosticCheckItem(
            name: "custom_ca",
            status: .pass,
            message: "Loaded \(doc.certificateCount) validated custom CA certificate(s)."
          )
        )
      } catch {
        checks.append(
          DiagnosticCheckItem(
            name: "custom_ca",
            status: .fail,
            code: "custom_ca_invalid",
            message: error.localizedDescription
          )
        )
      }
    case .corrupted(let reason):
      checks.append(
        DiagnosticCheckItem(
          name: "custom_ca",
          status: .fail,
          code: "custom_ca_corrupted",
          message: reason
        )
      )
    }

    if case .corrupted(let reason) = controlStateStore.readStatus() {
      checks.append(
        DiagnosticCheckItem(
          name: "control_state",
          status: .fail,
          code: "control_state_corrupted",
          message: reason
        )
      )
    } else {
      checks.append(
        DiagnosticCheckItem(
          name: "control_state",
          status: .pass,
          message: "Control state store readable."
        )
      )
    }

    let overallOk = !checks.contains { $0.status == .fail }
    let report = DriveDiagnosticsReport(
      capturedAt: OutpostISO8601.format(clock()),
      appVersion: appVersion,
      appGroupId: config.appGroupID,
      keychainAccessGroup: config.keychainAccessGroup,
      domainIdentifier: config.domainIdentifier,
      supportsSyncingTrash: observedSupportsSyncingTrash,
      checks: checks,
      overallOk: overallOk
    )
    try? diagnosticsSnapshotStore.write(report)
    return report
  }

  // MARK: - Open UI Signaling

  /// Persists an `OpenUIRequest` in the App Group container and opens the custom URL scheme
  /// (`outpost-drive://open-ui?tab=<tab>&request_id=...`) so the companion menu-bar app
  /// launches/focuses directly onto the requested tab.
  @discardableResult
  public func openUI(tab: OpenUITab, itemId: String? = nil) throws -> DriveOpenUIResult {
    let requestId = UUID().uuidString.lowercased()
    let now = OutpostISO8601.format(clock())
    let request = OpenUIRequest(
      requestId: requestId,
      tab: tab,
      itemId: itemId,
      requestedAt: now
    )
    try openUIRequestStore.writeRequest(request)
    let wakeURL = OutpostDriveCustomURL.openUIURL(
      scheme: config.urlScheme,
      tab: tab,
      requestId: requestId,
      itemId: itemId
    ) ?? URL(string: "\(config.urlScheme)://open-ui?tab=\(tab.rawValue)")!
    let launched = urlOpener.open(wakeURL)
    return DriveOpenUIResult(request: request, wakeURL: wakeURL, launchedApp: launched)
  }

  /// Atomically consumes a pending `OpenUIRequest` inside the companion menu-bar app.
  @discardableResult
  public func consumePendingOpenUIRequest() throws -> OpenUIRequest? {
    try openUIRequestStore.consumeIfPending(now: OutpostISO8601.format(clock()))
  }

  // MARK: - Private Helpers

  private func isSignedIn() -> Bool {
    if case .ok = authStore.readCredentials() {
      return true
    }
    return authStore.getSignInMarker().signedIn
  }

  private func resolveAccountKey() -> OutpostDriveAccountKey? {
    let marker = authStore.getSignInMarker()
    if marker.signedIn, let inst = marker.instanceUrl, let uid = marker.userId, !inst.isEmpty, !uid.isEmpty {
      return OutpostDriveAccountKey(instanceUrl: inst, userId: uid)
    }
    if let lock = controlStateStore.load()?.lockState,
       lock.isLocked,
       let inst = lock.instanceUrl,
       let uid = lock.userId,
       !inst.isEmpty,
       !uid.isEmpty {
      return OutpostDriveAccountKey(instanceUrl: inst, userId: uid)
    }
    return nil
  }

  private func buildAndPersistStatus(
    overrideLastSyncAt: String?,
    clearLastError: Bool
  ) async -> DriveStatusSnapshot {
    let snapshot = await computeStatusSnapshot(
      overrideLastSyncAt: overrideLastSyncAt,
      clearLastError: clearLastError
    )
    // Only processes that own live SSE state (companion app) or explicit state mutations
    // (`overrideLastSyncAt != nil || clearLastError`) persist `status-snapshot.json` so
    // read-only CLI `status` calls never race with the companion app's shutdown writes.
    if sseConnectedProvider != nil || overrideLastSyncAt != nil || clearLastError {
      try? statusSnapshotStore.write(snapshot)
    }
    return snapshot
  }

  private static func isProcessAlive(_ pid: Int32) -> Bool {
    guard pid > 1 else { return false }
    if Darwin.kill(pid, 0) == 0 {
      return true
    }
    return errno == EPERM
  }

  private func computeStatusSnapshot(
    overrideLastSyncAt: String?,
    clearLastError: Bool
  ) async -> DriveStatusSnapshot {
    let now = OutpostISO8601.format(clock())
    let prior = statusSnapshotStore.load()
    let control = controlStateStore.load()
    let pendingRevocationAction: DriveRevocationAction? = {
      if case .present(let marker) = authStore.readPendingRevocationMarkerStatus() {
        return marker.action
      }
      return nil
    }()
    let isLocked = controlStateStore.isLocked()
    let revocationTeardownInProgress = pendingRevocationAction != nil && !isLocked
    let isPaused = controlStateStore.isPaused()
    let signedIn = isSignedIn()
    let account = resolveAccountKey() ?? prior?.account

    let marksCount = availableOfflineMarksStore.allMarks(forAccount: account).count
    let conflictsCount = conflictHandoffStore.listConflictEnvelopes().count
    let trashHoldsCount = trashHoldStore.allHolds(forAccount: account).count
    let queuedCount = fileProviderStateStore.listPendingMutations().count
    let liveCacheStatus: DriveCacheStatusSnapshot?
    if signedIn && !isLocked, let provider = cacheStatusProvider {
      liveCacheStatus = await provider(account)
    } else {
      liveCacheStatus = nil
    }
    let pendingHint: Int
    if let liveCount = liveCacheStatus?.pendingItemsHintCount {
      pendingHint = liveCount
    } else if signedIn {
      pendingHint = (try? await domainController.pendingItemsHintCount()) ?? 0
    } else {
      pendingHint = 0
    }
    let pendingChangesCount = max(queuedCount, pendingHint)

    let mountpoint: String?
    if signedIn && !isLocked {
      mountpoint = (try? await domainController.mountpointURL())?.path ?? prior?.mountpoint
    } else if revocationTeardownInProgress {
      // While a confirmed lock or wipe teardown is still executing (`PendingRevocationMarker`
      // is present after `OutpostAuthStoreCore` cleared Keychain credentials), reflect the
      // live domain mount state so observers never observe a premature `signed_out` or
      // `locked` transition before durable stores and domain teardown finish.
      mountpoint = (try? await domainController.mountpointURL())?.path
    } else {
      mountpoint = nil
    }

    // Use live SSE connection state directly when this process owns the SSE client
    // (never OR with a stale persisted `true`); non-SSE observers (such as the CLI)
    // inherit the companion app's persisted `sseConnected` state for the active account
    // only while the owning companion app PID (when recorded) is still alive.
    let activeAccountSession = signedIn && !isLocked
    let sseLive: Bool
    let resolvedSSEOwnerPid: Int32?
    if let sseConnectedProvider {
      sseLive = activeAccountSession && sseConnectedProvider()
      resolvedSSEOwnerPid = sseLive ? getpid() : nil
    } else if activeAccountSession, prior?.account == account, prior?.sseConnected == true {
      if let ownerPid = prior?.sseOwnerPid {
        sseLive = Self.isProcessAlive(ownerPid)
        resolvedSSEOwnerPid = sseLive ? ownerPid : nil
      } else {
        sseLive = true
        resolvedSSEOwnerPid = nil
      }
    } else {
      sseLive = false
      resolvedSSEOwnerPid = nil
    }
    let transfers: DriveTransferSummary
    let resolvedMaterializedBytes: Int64
    let resolvedAvailableOfflineBytes: Int64
    let resolvedUpdateNotice: DriveUpdateNotice?
    if activeAccountSession {
      transfers = liveCacheStatus?.transfers ?? prior?.transfers ?? DriveTransferSummary()
      resolvedMaterializedBytes = liveCacheStatus?.materializedBytes ?? prior?.materializedBytes ?? 0
      resolvedAvailableOfflineBytes = liveCacheStatus?.availableOfflineBytes ?? prior?.availableOfflineBytes ?? 0
      if let provider = updateNoticeProvider {
        resolvedUpdateNotice = provider()
      } else {
        resolvedUpdateNotice = prior?.updateNotice
      }
    } else {
      transfers = DriveTransferSummary()
      resolvedMaterializedBytes = 0
      resolvedAvailableOfflineBytes = 0
      resolvedUpdateNotice = nil
    }
    // Authoritative compatibility state lives in ControlStateStore (never fall back to stale `.appTooOld`).
    let compatibility = control?.compatibilityState
    let reachability = reachabilityProvider()

    let connectionState: DriveConnectionState
    if isLocked {
      connectionState = .locked
    } else if revocationTeardownInProgress {
      connectionState = .syncing
    } else if compatibility?.status == .appTooOld {
      connectionState = .appTooOld
    } else if !signedIn {
      connectionState = .signedOut
    } else if isPaused {
      connectionState = .paused
    } else if conflictsCount > 0 || trashHoldsCount > 0 {
      connectionState = .conflict
    } else if reachability == .unsatisfied {
      connectionState = .offline
    } else if pendingChangesCount > 0 || transfers.activeUploads > 0 || transfers.activeDownloads > 0 {
      connectionState = .syncing
    } else {
      connectionState = .synced
    }

    let resolvedLastError: String?
    if clearLastError {
      resolvedLastError = nil
    } else if isLocked {
      resolvedLastError = control?.lockState.reason
    } else {
      resolvedLastError = prior?.lastError
    }

    return DriveStatusSnapshot(
      capturedAt: now,
      account: signedIn || isLocked ? account : nil,
      connectionState: connectionState,
      mountpoint: mountpoint,
      sseConnected: activeAccountSession && sseLive,
      sseOwnerPid: activeAccountSession ? resolvedSSEOwnerPid : nil,
      isPaused: isPaused,
      pendingChangesCount: pendingChangesCount,
      conflictsCount: conflictsCount,
      trashHoldsCount: trashHoldsCount,
      materializedBytes: resolvedMaterializedBytes,
      availableOfflineBytes: resolvedAvailableOfflineBytes,
      availableOfflineCount: marksCount,
      transfers: transfers,
      compatibility: compatibility,
      updateNotice: resolvedUpdateNotice,
      lastSyncAt: overrideLastSyncAt ?? prior?.lastSyncAt,
      lastError: resolvedLastError
    )
  }

  /// Resolves a user-supplied Drive path (absolute under mountpoint or relative) strictly
  /// against known Drive items; returns `.rootContainer` only for the root path itself and
  /// `nil` for unknown paths so typos never silently sync the root.
  private func resolveContainerIdentifier(forPath rawPath: String) async -> NSFileProviderItemIdentifier? {
    var candidate = rawPath
    if let mountPath = (try? await domainController.mountpointURL())?.path {
      let cleanMount = mountPath.hasSuffix("/") ? String(mountPath.dropLast()) : mountPath
      if candidate == cleanMount || candidate == "\(cleanMount)/" {
        return .rootContainer
      }
      if candidate.hasPrefix("\(cleanMount)/") {
        candidate = String(candidate.dropFirst(cleanMount.count + 1))
      }
    }
    if candidate == "/" || candidate == "." {
      return .rootContainer
    }
    let trimmed = candidate.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    guard !trimmed.isEmpty else {
      return .rootContainer
    }

    if let data = try? Data(contentsOf: fileProviderStateStore.itemCacheFileURL),
       let cached = try? JSONDecoder().decode([String: CachedDriveItemRecord].self, from: data) {
      // Exact case-sensitive match first.
      for item in cached.values {
        let itemPath = (item.path ?? item.name).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if itemPath == trimmed {
          if item.isFolder {
            return NSFileProviderItemIdentifier(item.id)
          }
          return item.parentId.map { NSFileProviderItemIdentifier($0) } ?? .rootContainer
        }
      }
    }
    return nil
  }

  private static func statusSemanticallyEqual(_ lhs: DriveStatusSnapshot, _ rhs: DriveStatusSnapshot) -> Bool {
    lhs.account == rhs.account &&
      lhs.connectionState == rhs.connectionState &&
      lhs.mountpoint == rhs.mountpoint &&
      lhs.sseConnected == rhs.sseConnected &&
      lhs.isPaused == rhs.isPaused &&
      lhs.pendingChangesCount == rhs.pendingChangesCount &&
      lhs.conflictsCount == rhs.conflictsCount &&
      lhs.trashHoldsCount == rhs.trashHoldsCount &&
      lhs.materializedBytes == rhs.materializedBytes &&
      lhs.availableOfflineBytes == rhs.availableOfflineBytes &&
      lhs.availableOfflineCount == rhs.availableOfflineCount &&
      lhs.transfers == rhs.transfers &&
      lhs.compatibility == rhs.compatibility &&
      lhs.updateNotice == rhs.updateNotice &&
      lhs.lastSyncAt == rhs.lastSyncAt &&
      lhs.lastError == rhs.lastError
  }
}
