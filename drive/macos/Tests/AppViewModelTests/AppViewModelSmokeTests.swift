import XCTest
@testable import OutpostDriveAppUI

final class AppViewModelSmokeTests: XCTestCase {
  func testAppUIModuleLoads() {
    XCTAssertEqual(OutpostDriveAppUIModule.moduleName, "OutpostDriveAppUI")
  }
}
