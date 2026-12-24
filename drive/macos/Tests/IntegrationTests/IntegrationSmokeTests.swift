import OutpostDriveMacCore
import XCTest

final class IntegrationSmokeTests: XCTestCase {
  func testIntegrationBinaryResolverEnforcesCIAndSkipsLocallyWhenUnset() throws {
    // 1. In CI (or when OUTPOST_INTEGRATION_REQUIRED=1), an unset binary MUST be treated as required.
    XCTAssertTrue(LiveOutpostBinaryResolver.isCIOrRequired(environment: ["CI": "true"]))
    XCTAssertTrue(LiveOutpostBinaryResolver.isCIOrRequired(environment: ["CI": "1"]))
    XCTAssertTrue(LiveOutpostBinaryResolver.isCIOrRequired(environment: ["OUTPOST_INTEGRATION_REQUIRED": "1"]))
    XCTAssertFalse(LiveOutpostBinaryResolver.isCIOrRequired(environment: [:]))

    // 2. Locally without OUTPOST_BIN, resolveBinaryPath skips cleanly via XCTSkip.
    do {
      _ = try LiveOutpostBinaryResolver.resolveBinaryPath(envVar: "OUTPOST_BIN", environment: [:])
      XCTFail("Expected XCTSkip when OUTPOST_BIN is unset locally")
    } catch is XCTSkip {
      // Expected clean local skip.
    }

    // 3. When running live integration tests, OUTPOST_BIN resolves to an executable binary.
    let bin = try LiveOutpostBinaryResolver.resolveBinaryPath(envVar: "OUTPOST_BIN")
    XCTAssertTrue(FileManager.default.isExecutableFile(atPath: bin))
    XCTAssertEqual(OutpostDriveMacCoreModule.moduleName, "OutpostDriveMacCore")
  }
}
