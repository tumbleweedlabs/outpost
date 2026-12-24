import XCTest
@testable import OutpostDriveCLICore

final class CLISmokeTests: XCTestCase {
  func testCLICoreVersionAndUnknownCommandExitCodes() {
    XCTAssertEqual(OutpostDriveCLIRunner.run(arguments: ["--version"]), 0)
    XCTAssertEqual(OutpostDriveCLIRunner.run(arguments: ["--help"]), 0)
    XCTAssertEqual(OutpostDriveCLIRunner.run(arguments: ["nonexistent-subcommand"]), 2)
    XCTAssertEqual(OutpostDriveCLIRunner.run(arguments: []), 2)
  }
}
