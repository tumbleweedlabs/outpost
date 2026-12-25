import FileProvider
import Foundation
import Security

/// Single shared domain factory inside `OutpostDriveMacCore` enforcing
/// `domain.supportsSyncingTrash = false` on EVERY constructed `NSFileProviderDomain`
/// (including `disconnect`, `reconnect`, `remove`, `waitForStabilization`, and `getUserVisibleURL`).
///
/// Spike #1346 proved that constructing a default `NSFileProviderDomain` without setting
/// `supportsSyncingTrash = false` silently flips it back to `true` across `disconnect`/`reconnect`.
public enum DriveFileProviderDomainFactory {
  /// Returns `[.alwaysEnabled]` only when the current signed process actually holds
  /// Apple's restricted `com.apple.developer.fileprovider.testing-mode` entitlement
  /// (e.g., local signed `--testing-mode` dev/verification builds). Production builds
  /// without this entitlement always return `[]`.
  public static func defaultTestingModesForCurrentProcess() -> NSFileProviderDomain.TestingModes {
    guard let task = SecTaskCreateFromSelf(nil) else {
      return []
    }
    guard let raw = SecTaskCopyValueForEntitlement(
      task,
      "com.apple.developer.fileprovider.testing-mode" as CFString,
      nil
    ) else {
      return []
    }
    if let flag = raw as? Bool, flag {
      return [.alwaysEnabled]
    }
    if let num = raw as? NSNumber, num.boolValue {
      return [.alwaysEnabled]
    }
    return []
  }

  public static func makeDomain(
    config: OutpostDriveMacConfig = .resolve(),
    testingModes: NSFileProviderDomain.TestingModes = []
  ) -> NSFileProviderDomain {
    let domain = NSFileProviderDomain(
      identifier: NSFileProviderDomainIdentifier(config.domainIdentifier),
      displayName: config.domainDisplayName
    )
    domain.supportsSyncingTrash = false
    if !testingModes.isEmpty {
      domain.testingModes = testingModes
    }
    return domain
  }
}

public enum DriveDomainRemovalMode: String, Codable, Equatable, Sendable {
  case removeAll = "remove_all"
  case preserveDirtyUserData = "preserve_dirty_user_data"

  public var nsRemovalMode: NSFileProviderManager.DomainRemovalMode {
    switch self {
    case .removeAll:
      return .removeAll
    case .preserveDirtyUserData:
      return .preserveDirtyUserData
    }
  }
}

public struct DriveDomainSummary: Codable, Equatable, Sendable {
  public let identifier: String
  public let displayName: String
  public let supportsSyncingTrash: Bool
  public let userEnabled: Bool
  public let isDisconnected: Bool
  public let isHidden: Bool

  public init(
    identifier: String,
    displayName: String,
    supportsSyncingTrash: Bool,
    userEnabled: Bool,
    isDisconnected: Bool,
    isHidden: Bool
  ) {
    self.identifier = identifier
    self.displayName = displayName
    self.supportsSyncingTrash = supportsSyncingTrash
    self.userEnabled = userEnabled
    self.isDisconnected = isDisconnected
    self.isHidden = isHidden
  }

  public init(domain: NSFileProviderDomain) {
    self.identifier = domain.identifier.rawValue
    self.displayName = domain.displayName
    self.supportsSyncingTrash = domain.supportsSyncingTrash
    self.userEnabled = domain.userEnabled
    self.isDisconnected = domain.isDisconnected
    self.isHidden = domain.isHidden
  }
}

public enum DriveDomainLifecycleError: Error, Equatable, LocalizedError, Sendable {
  case managerUnavailable(domainIdentifier: String)

  public var errorDescription: String? {
    switch self {
    case .managerUnavailable(let id):
      return "NSFileProviderManager is unavailable for domain '\(id)'."
    }
  }
}

/// Injectable seam over `NSFileProviderManager` so `DriveDomainLifecycleController`,
/// `DriveRevocationCoordinator`, `DriveSignOutCoordinator`, and `DriveControlPlane`
/// are 100% unit-testable without requiring a signed host app or live `fileproviderd`.
public protocol FileProviderDomainManagerClient: Sendable {
  func domains() async throws -> [DriveDomainSummary]
  func addDomain(_ domain: NSFileProviderDomain) async throws
  func disconnect(
    domain: NSFileProviderDomain,
    reason: String,
    options: NSFileProviderManager.DisconnectionOptions
  ) async throws
  func reconnect(domain: NSFileProviderDomain) async throws
  func remove(domain: NSFileProviderDomain, mode: DriveDomainRemovalMode) async throws -> URL?
  func waitForStabilization(domain: NSFileProviderDomain) async throws
  func userVisibleURL(
    for itemIdentifier: NSFileProviderItemIdentifier,
    domain: NSFileProviderDomain
  ) async throws -> URL
  func signalEnumerator(
    for containerItemIdentifier: NSFileProviderItemIdentifier,
    domain: NSFileProviderDomain
  ) async throws
  func signalErrorResolved(_ error: Error, domain: NSFileProviderDomain) async throws
  /// Returns the count reported by `enumeratorForPendingItems()` — strictly a display hint,
  /// never authoritative proof of zero dirty local files.
  func pendingItemsHintCount(domain: NSFileProviderDomain) async throws -> Int
}

/// Production `NSFileProviderManager`-backed client.
public final class SystemFileProviderDomainManagerClient: FileProviderDomainManagerClient, @unchecked Sendable {
  public init() {}

  public func domains() async throws -> [DriveDomainSummary] {
    let raw = try await NSFileProviderManager.domains()
    return raw.map(DriveDomainSummary.init(domain:))
  }

  public func addDomain(_ domain: NSFileProviderDomain) async throws {
    domain.supportsSyncingTrash = false
    try await NSFileProviderManager.add(domain)
  }

  public func disconnect(
    domain: NSFileProviderDomain,
    reason: String,
    options: NSFileProviderManager.DisconnectionOptions
  ) async throws {
    domain.supportsSyncingTrash = false
    guard let manager = NSFileProviderManager(for: domain) else {
      throw DriveDomainLifecycleError.managerUnavailable(domainIdentifier: domain.identifier.rawValue)
    }
    try await manager.disconnect(reason: reason, options: options)
  }

  public func reconnect(domain: NSFileProviderDomain) async throws {
    domain.supportsSyncingTrash = false
    guard let manager = NSFileProviderManager(for: domain) else {
      throw DriveDomainLifecycleError.managerUnavailable(domainIdentifier: domain.identifier.rawValue)
    }
    try await manager.reconnect()
  }

  public func remove(domain: NSFileProviderDomain, mode: DriveDomainRemovalMode) async throws -> URL? {
    domain.supportsSyncingTrash = false
    return try await NSFileProviderManager.remove(domain, mode: mode.nsRemovalMode)
  }

  public func waitForStabilization(domain: NSFileProviderDomain) async throws {
    domain.supportsSyncingTrash = false
    guard let manager = NSFileProviderManager(for: domain) else {
      throw DriveDomainLifecycleError.managerUnavailable(domainIdentifier: domain.identifier.rawValue)
    }
    try await manager.waitForStabilization()
  }

  public func userVisibleURL(
    for itemIdentifier: NSFileProviderItemIdentifier,
    domain: NSFileProviderDomain
  ) async throws -> URL {
    domain.supportsSyncingTrash = false
    guard let manager = NSFileProviderManager(for: domain) else {
      throw DriveDomainLifecycleError.managerUnavailable(domainIdentifier: domain.identifier.rawValue)
    }
    return try await manager.getUserVisibleURL(for: itemIdentifier)
  }

  public func signalEnumerator(
    for containerItemIdentifier: NSFileProviderItemIdentifier,
    domain: NSFileProviderDomain
  ) async throws {
    domain.supportsSyncingTrash = false
    guard let manager = NSFileProviderManager(for: domain) else {
      throw DriveDomainLifecycleError.managerUnavailable(domainIdentifier: domain.identifier.rawValue)
    }
    try await manager.signalEnumerator(for: containerItemIdentifier)
  }

  public func signalErrorResolved(_ error: Error, domain: NSFileProviderDomain) async throws {
    domain.supportsSyncingTrash = false
    guard let manager = NSFileProviderManager(for: domain) else {
      throw DriveDomainLifecycleError.managerUnavailable(domainIdentifier: domain.identifier.rawValue)
    }
    try await manager.signalErrorResolved(error)
  }

  public func pendingItemsHintCount(domain: NSFileProviderDomain) async throws -> Int {
    domain.supportsSyncingTrash = false
    guard let manager = NSFileProviderManager(for: domain) else {
      return 0
    }
    let enumerator = manager.enumeratorForPendingItems()
    return try await PendingItemsCountCollector.count(using: enumerator)
  }
}

private final class PendingItemsCountCollector: NSObject, NSFileProviderEnumerationObserver, @unchecked Sendable {
  private let lock = NSLock()
  private var itemCount = 0
  private var nextPage: NSFileProviderPage?
  private var continuation: CheckedContinuation<NSFileProviderPage?, Error>?

  static func count(using enumerator: NSFileProviderEnumerator) async throws -> Int {
    defer { enumerator.invalidate() }
    var page = NSFileProviderPage(NSFileProviderPage.initialPageSortedByDate as Data)
    var total = 0
    while true {
      let collector = PendingItemsCountCollector()
      let followingPage: NSFileProviderPage? = try await withCheckedThrowingContinuation { cont in
        collector.continuation = cont
        enumerator.enumerateItems(for: collector, startingAt: page)
      }
      total += collector.lock.withLock { collector.itemCount }
      guard let followingPage else {
        return total
      }
      page = followingPage
    }
  }

  func didEnumerate(_ updatedItems: [NSFileProviderItemProtocol]) {
    lock.withLock {
      itemCount += updatedItems.count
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

/// Canonical `NSFileProviderDomain` lifecycle controller shared by the menu-bar app,
/// `.appex` revocation teardown, and `outpost-drive` CLI.
public final class DriveDomainLifecycleController: Sendable {
  public let config: OutpostDriveMacConfig
  public let client: FileProviderDomainManagerClient

  public init(
    config: OutpostDriveMacConfig = .resolve(),
    client: FileProviderDomainManagerClient = SystemFileProviderDomainManagerClient()
  ) {
    self.config = config
    self.client = client
  }

  public func makeDomain(
    testingModes: NSFileProviderDomain.TestingModes = []
  ) -> NSFileProviderDomain {
    DriveFileProviderDomainFactory.makeDomain(config: config, testingModes: testingModes)
  }

  @discardableResult
  public func registerDomain(
    testingModes: NSFileProviderDomain.TestingModes? = nil
  ) async throws -> DriveDomainSummary {
    let resolvedModes = testingModes ?? DriveFileProviderDomainFactory.defaultTestingModesForCurrentProcess()
    let domain = makeDomain(testingModes: resolvedModes)
    try await client.addDomain(domain)
    return DriveDomainSummary(domain: domain)
  }

  public func disconnectDomain(
    reason: String,
    options: NSFileProviderManager.DisconnectionOptions = [.temporary]
  ) async throws {
    let domain = makeDomain()
    try await client.disconnect(domain: domain, reason: reason, options: options)
  }

  public func reconnectDomain() async throws {
    let domain = makeDomain()
    try await client.reconnect(domain: domain)
  }

  @discardableResult
  public func removeDomain(mode: DriveDomainRemovalMode) async throws -> URL? {
    let domain = makeDomain()
    return try await client.remove(domain: domain, mode: mode)
  }

  public func waitForStabilization() async throws {
    let domain = makeDomain()
    try await client.waitForStabilization(domain: domain)
  }

  public func mountpointURL() async throws -> URL {
    try await userVisibleURL(for: .rootContainer)
  }

  public func userVisibleURL(for itemIdentifier: NSFileProviderItemIdentifier) async throws -> URL {
    let domain = makeDomain()
    return try await client.userVisibleURL(for: itemIdentifier, domain: domain)
  }

  public func signalWorkingSet() async throws {
    try await signalContainer(.workingSet)
  }

  public func signalContainer(_ containerItemIdentifier: NSFileProviderItemIdentifier) async throws {
    let domain = makeDomain()
    try await client.signalEnumerator(for: containerItemIdentifier, domain: domain)
  }

  /// Signals that server reachability is restored (`NSFileProviderError(.serverUnreachable)`)
  /// and refreshes `.workingSet`. Always attempts `.workingSet` refresh even if
  /// `signalErrorResolved` throws so sync recovery is never skipped.
  public func signalServerReachableAndRefreshWorkingSet() async throws {
    let domain = makeDomain()
    var firstError: Error?
    do {
      try await client.signalErrorResolved(NSFileProviderError(.serverUnreachable), domain: domain)
    } catch {
      firstError = error
    }
    do {
      try await client.signalEnumerator(for: .workingSet, domain: domain)
    } catch {
      if firstError == nil {
        firstError = error
      }
    }
    if let firstError {
      throw firstError
    }
  }

  /// Signals that a specific File Provider error (e.g. `.cannotSynchronize` on pause/resume)
  /// has been resolved.
  public func signalErrorResolved(_ error: Error) async throws {
    let domain = makeDomain()
    try await client.signalErrorResolved(error, domain: domain)
  }

  /// Removes the domain, treating an already-absent domain (`NSFileProviderError.noSuchItem` /
  /// `NSFileNoSuchFileError` or confirmed absent in `domains()`) as a clean `nil` result,
  /// while propagating real removal failures so callers never mistake errors for "no dirty files".
  public func removeDomainIfPresent(mode: DriveDomainRemovalMode) async throws -> URL? {
    let domain = makeDomain()
    do {
      return try await client.remove(domain: domain, mode: mode)
    } catch {
      if Self.isDomainAbsentError(error) {
        return nil
      }
      do {
        if try await inspectDomainStatus() == nil {
          return nil
        }
      } catch {}
      throw error
    }
  }

  public static func isDomainAbsentError(_ error: Error) -> Bool {
    let nsError = error as NSError
    if nsError.domain == NSCocoaErrorDomain && nsError.code == NSFileNoSuchFileError {
      return true
    }
    if nsError.domain == NSFileProviderErrorDomain &&
        (nsError.code == NSFileProviderError.noSuchItem.rawValue || nsError.code == -2001) {
      return true
    }
    return false
  }

  public func inspectDomainStatus() async throws -> DriveDomainSummary? {
    let all = try await client.domains()
    return all.first { $0.identifier == config.domainIdentifier }
  }

  /// Display hint only — never treat 0 as proof that zero dirty files exist.
  public func pendingItemsHintCount() async throws -> Int {
    let domain = makeDomain()
    return try await client.pendingItemsHintCount(domain: domain)
  }
}
