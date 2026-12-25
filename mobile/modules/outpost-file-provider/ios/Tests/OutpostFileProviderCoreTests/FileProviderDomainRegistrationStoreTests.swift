import Foundation
import XCTest

@testable import OutpostFileProviderCore

final class FileProviderDomainRegistrationStoreTests: XCTestCase {
  private func makeTempDir() throws -> URL {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-fp-domain-tracker-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    addTeardownBlock {
      try? FileManager.default.removeItem(at: dir)
    }
    return dir
  }

  func testFreshInstallMarksCleanAndSkipsFileProviderQuery() throws {
    let dir = try makeTempDir()
    let store = FileProviderDomainRegistrationStore(directoryURL: dir)

    // Before launch initialization, defaults fail-closed (true).
    XCTAssertTrue(store.mayHaveRegisteredDomains)

    try store.initializeOnLaunch(isFreshInstall: true)
    XCTAssertFalse(store.mayHaveRegisteredDomains)

    let cleanURL = dir.appendingPathComponent(FileProviderDomainRegistrationStore.cleanMarkerFilename)
    let values = try cleanURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
    XCTAssertEqual(values.isExcludedFromBackup, true)
  }

  func testUpgradeFromExistingInstallStaysFailClosedUntilCleared() throws {
    let dir = try makeTempDir()
    let store = FileProviderDomainRegistrationStore(directoryURL: dir)

    try store.initializeOnLaunch(isFreshInstall: false)
    XCTAssertTrue(store.mayHaveRegisteredDomains)

    try store.markCleared()
    XCTAssertFalse(store.mayHaveRegisteredDomains)
  }

  func testRegisterAndClearRoundTripAndNeverResetByLaunchInit() throws {
    let dir = try makeTempDir()
    let store = FileProviderDomainRegistrationStore(directoryURL: dir)

    try store.initializeOnLaunch(isFreshInstall: true)
    XCTAssertFalse(store.mayHaveRegisteredDomains)

    try store.markRegistered()
    XCTAssertTrue(store.mayHaveRegisteredDomains)

    // Even if initializeOnLaunch(isFreshInstall: true) is called again after registration,
    // an existing registered marker must never be overridden.
    try store.initializeOnLaunch(isFreshInstall: true)
    XCTAssertTrue(store.mayHaveRegisteredDomains)

    try store.markCleared()
    XCTAssertFalse(store.mayHaveRegisteredDomains)
  }

  func testConflictingMarkersFailClosed() throws {
    let dir = try makeTempDir()
    let store = FileProviderDomainRegistrationStore(directoryURL: dir)

    // Simulate a crash leaving both marker files on disk.
    let regURL = dir.appendingPathComponent(FileProviderDomainRegistrationStore.registeredMarkerFilename)
    let cleanURL = dir.appendingPathComponent(FileProviderDomainRegistrationStore.cleanMarkerFilename)
    try Data("1\n".utf8).write(to: regURL)
    try Data("1\n".utf8).write(to: cleanURL)

    XCTAssertTrue(store.mayHaveRegisteredDomains)
  }
}
