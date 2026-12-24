import XCTest
import OutpostDriveMacCore

final class IntegrationSmokeTests: XCTestCase {
  func testIntegrationTargetCompilesAndSkipsLiveServerWhenUnset() throws {
    if ProcessInfo.processInfo.environment["OUTPOST_BIN"] == nil {
      throw XCTSkip("OUTPOST_BIN not set; live Go server integration tests run in #1357.")
    }
    XCTAssertEqual(OutpostDriveMacCoreModule.moduleName, "OutpostDriveMacCore")
  }
}
