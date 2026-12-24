import FileProvider
import Foundation
import OutpostDriveMacCore
import XCTest

/// Deterministic in-memory `FileProviderDomainManagerClient` fake recording every domain
/// operation and verifying `supportsSyncingTrash == false` on every call.
final class MockFileProviderDomainManagerClient: FileProviderDomainManagerClient, @unchecked Sendable {
  enum Operation: Equatable, Sendable {
    case add(identifier: String, supportsSyncingTrash: Bool)
    case disconnect(identifier: String, supportsSyncingTrash: Bool, reason: String, temporary: Bool)
    case reconnect(identifier: String, supportsSyncingTrash: Bool)
    case remove(identifier: String, supportsSyncingTrash: Bool, mode: DriveDomainRemovalMode)
    case waitForStabilization(identifier: String, supportsSyncingTrash: Bool)
    case userVisibleURL(identifier: String, itemIdentifier: String)
    case signalEnumerator(identifier: String, containerIdentifier: String)
    case signalErrorResolved(identifier: String, errorDomain: String, errorCode: Int)
  }

  private let lock = NSLock()
  private(set) var operations: [Operation] = []
  var registeredDomains: [DriveDomainSummary] = []
  var removeReturnURL: URL?
  var mountpointURL = URL(fileURLWithPath: "/Users/test/Library/CloudStorage/OutpostDrive-OutpostDrive", isDirectory: true)
  var pendingItemsHint: Int = 0
  var addError: Error?
  var disconnectError: Error?
  var reconnectError: Error?
  var removeError: Error?
  var waitError: Error?
  var userVisibleURLError: Error?
  var signalError: Error?
  var onOperation: (@Sendable (Operation) -> Void)?

  private func record(_ op: Operation) {
    let hook: (@Sendable (Operation) -> Void)? = lock.withLock {
      operations.append(op)
      return onOperation
    }
    hook?(op)
  }

  func snapshotOperations() -> [Operation] {
    lock.withLock { operations }
  }

  func domains() async throws -> [DriveDomainSummary] {
    lock.withLock { registeredDomains }
  }

  func addDomain(_ domain: NSFileProviderDomain) async throws {
    record(.add(identifier: domain.identifier.rawValue, supportsSyncingTrash: domain.supportsSyncingTrash))
    if let err = lock.withLock({ addError }) { throw err }
    let summary = DriveDomainSummary(
      identifier: domain.identifier.rawValue,
      displayName: domain.displayName,
      supportsSyncingTrash: domain.supportsSyncingTrash,
      userEnabled: true,
      isDisconnected: false,
      isHidden: domain.isHidden
    )
    lock.withLock {
      registeredDomains.removeAll { $0.identifier == summary.identifier }
      registeredDomains.append(summary)
    }
  }

  func disconnect(
    domain: NSFileProviderDomain,
    reason: String,
    options: NSFileProviderManager.DisconnectionOptions
  ) async throws {
    record(.disconnect(
      identifier: domain.identifier.rawValue,
      supportsSyncingTrash: domain.supportsSyncingTrash,
      reason: reason,
      temporary: options.contains(.temporary)
    ))
    if let err = lock.withLock({ disconnectError }) { throw err }
    lock.withLock {
      registeredDomains = registeredDomains.map { existing in
        guard existing.identifier == domain.identifier.rawValue else { return existing }
        return DriveDomainSummary(
          identifier: existing.identifier,
          displayName: existing.displayName,
          supportsSyncingTrash: domain.supportsSyncingTrash,
          userEnabled: existing.userEnabled,
          isDisconnected: true,
          isHidden: existing.isHidden
        )
      }
    }
  }

  func reconnect(domain: NSFileProviderDomain) async throws {
    record(.reconnect(identifier: domain.identifier.rawValue, supportsSyncingTrash: domain.supportsSyncingTrash))
    if let err = lock.withLock({ reconnectError }) { throw err }
    lock.withLock {
      registeredDomains = registeredDomains.map { existing in
        guard existing.identifier == domain.identifier.rawValue else { return existing }
        return DriveDomainSummary(
          identifier: existing.identifier,
          displayName: existing.displayName,
          supportsSyncingTrash: domain.supportsSyncingTrash,
          userEnabled: existing.userEnabled,
          isDisconnected: false,
          isHidden: existing.isHidden
        )
      }
    }
  }

  func remove(domain: NSFileProviderDomain, mode: DriveDomainRemovalMode) async throws -> URL? {
    record(.remove(
      identifier: domain.identifier.rawValue,
      supportsSyncingTrash: domain.supportsSyncingTrash,
      mode: mode
    ))
    if let err = lock.withLock({ removeError }) { throw err }
    return lock.withLock {
      registeredDomains.removeAll { $0.identifier == domain.identifier.rawValue }
      return mode == .preserveDirtyUserData ? removeReturnURL : nil
    }
  }

  func waitForStabilization(domain: NSFileProviderDomain) async throws {
    record(.waitForStabilization(
      identifier: domain.identifier.rawValue,
      supportsSyncingTrash: domain.supportsSyncingTrash
    ))
    if let err = lock.withLock({ waitError }) { throw err }
  }

  func userVisibleURL(
    for itemIdentifier: NSFileProviderItemIdentifier,
    domain: NSFileProviderDomain
  ) async throws -> URL {
    record(.userVisibleURL(
      identifier: domain.identifier.rawValue,
      itemIdentifier: itemIdentifier.rawValue
    ))
    if let err = lock.withLock({ userVisibleURLError }) { throw err }
    let root = lock.withLock { mountpointURL }
    if itemIdentifier == .rootContainer {
      return root
    }
    return root.appendingPathComponent(itemIdentifier.rawValue)
  }

  func signalEnumerator(
    for containerItemIdentifier: NSFileProviderItemIdentifier,
    domain: NSFileProviderDomain
  ) async throws {
    record(.signalEnumerator(
      identifier: domain.identifier.rawValue,
      containerIdentifier: containerItemIdentifier.rawValue
    ))
    if let err = lock.withLock({ signalError }) { throw err }
  }

  func signalErrorResolved(_ error: Error, domain: NSFileProviderDomain) async throws {
    let nsError = error as NSError
    record(.signalErrorResolved(
      identifier: domain.identifier.rawValue,
      errorDomain: nsError.domain,
      errorCode: nsError.code
    ))
    if let err = lock.withLock({ signalError }) { throw err }
  }

  func pendingItemsHintCount(domain: NSFileProviderDomain) async throws -> Int {
    lock.withLock { pendingItemsHint }
  }
}

final class DriveDomainLifecycleControllerTests: XCTestCase {
  func testEveryDomainOperationExplicitlySetsSupportsSyncingTrashFalse() async throws {
    let config = OutpostDriveMacConfig()
    let client = MockFileProviderDomainManagerClient()
    let preservedURL = URL(fileURLWithPath: "/tmp/preserved-dirty-folder", isDirectory: true)
    client.removeReturnURL = preservedURL

    let controller = DriveDomainLifecycleController(config: config, client: client)

    let registered = try await controller.registerDomain()
    XCTAssertFalse(registered.supportsSyncingTrash)
    XCTAssertEqual(registered.identifier.rawValue, config.domainIdentifier)
    XCTAssertEqual(registered.displayName, config.domainDisplayName)

    let mountURL = try await controller.mountpointURL()
    XCTAssertEqual(mountURL, client.mountpointURL)

    let itemURL = try await controller.userVisibleURL(for: NSFileProviderItemIdentifier("doc-42"))
    XCTAssertEqual(itemURL, client.mountpointURL.appendingPathComponent("doc-42"))

    try await controller.disconnectDomain(reason: "Verifying revocation", options: [.temporary])
    let disconnectedStatus = try await controller.inspectDomainStatus()
    XCTAssertEqual(disconnectedStatus?.isDisconnected, true)
    XCTAssertEqual(disconnectedStatus?.supportsSyncingTrash, false)

    try await controller.reconnectDomain()
    let reconnectedStatus = try await controller.inspectDomainStatus()
    XCTAssertEqual(reconnectedStatus?.isDisconnected, false)
    XCTAssertEqual(reconnectedStatus?.supportsSyncingTrash, false)

    try await controller.waitForStabilization()
    try await controller.signalServerReachableAndRefreshWorkingSet()

    let returnedPreserved = try await controller.removeDomain(mode: .preserveDirtyUserData)
    XCTAssertEqual(returnedPreserved, preservedURL)

    _ = try await controller.registerDomain()
    let removedAll = try await controller.removeDomain(mode: .removeAll)
    XCTAssertNil(removedAll)

    let ops = client.snapshotOperations()
    XCTAssertEqual(ops, [
      .add(identifier: config.domainIdentifier, supportsSyncingTrash: false),
      .userVisibleURL(identifier: config.domainIdentifier, itemIdentifier: NSFileProviderItemIdentifier.rootContainer.rawValue),
      .userVisibleURL(identifier: config.domainIdentifier, itemIdentifier: "doc-42"),
      .disconnect(identifier: config.domainIdentifier, supportsSyncingTrash: false, reason: "Verifying revocation", temporary: true),
      .reconnect(identifier: config.domainIdentifier, supportsSyncingTrash: false),
      .waitForStabilization(identifier: config.domainIdentifier, supportsSyncingTrash: false),
      .signalErrorResolved(
        identifier: config.domainIdentifier,
        errorDomain: NSFileProviderErrorDomain,
        errorCode: NSFileProviderError.serverUnreachable.rawValue
      ),
      .signalEnumerator(identifier: config.domainIdentifier, containerIdentifier: NSFileProviderItemIdentifier.workingSet.rawValue),
      .remove(identifier: config.domainIdentifier, supportsSyncingTrash: false, mode: .preserveDirtyUserData),
      .add(identifier: config.domainIdentifier, supportsSyncingTrash: false),
      .remove(identifier: config.domainIdentifier, supportsSyncingTrash: false, mode: .removeAll),
    ])
  }

  func testDefaultTestingModesIsEmptyWithoutTestingModeEntitlement() {
    // Unsigned / production processes without `com.apple.developer.fileprovider.testing-mode`
    // must always default to empty testingModes so production builds never request testing mode.
    XCTAssertTrue(DriveFileProviderDomainFactory.defaultTestingModesForCurrentProcess().isEmpty)
  }
}
