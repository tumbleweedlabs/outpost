import FileProvider
import XCTest
import OutpostDriveMacCore
@testable import OutpostDriveFileProviderAdapter

final class AdapterSmokeTests: XCTestCase {
  func testDomainFactoryExplicitlyDisablesSyncingTrash() {
    let config = OutpostDriveMacConfig(
      teamID: "TEAM123456",
      appBundleID: "com.tumbleweedlabs.outpost.drive"
    )
    let domain = OutpostDriveDomainFactory.makeDomain(config: config)
    XCTAssertEqual(domain.identifier.rawValue, "com.tumbleweedlabs.outpost.drive.domain")
    XCTAssertEqual(domain.displayName, "Outpost Drive")
    XCTAssertFalse(domain.supportsSyncingTrash)
  }

  func testExtensionServiceSourceIsRestrictedAndUsesConfigServiceName() throws {
    let config = OutpostDriveMacConfig(
      teamID: "TEAM123456",
      appBundleID: "com.tumbleweedlabs.outpost.drive"
    )
    let handler = OutpostDriveExtensionScaffoldXPCHandler(config: config)
    let source = OutpostDriveExtensionServiceSource(config: config, handler: handler)
    XCTAssertTrue(source.isRestricted)
    XCTAssertEqual(source.serviceName.rawValue, "com.tumbleweedlabs.outpost.drive.control")
    _ = try source.makeListenerEndpoint()
  }
}
