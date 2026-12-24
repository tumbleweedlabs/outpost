import Foundation
import OutpostDriveMacCore
import XCTest

final class DrivePreferencesStoreTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-prefs-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testDefaultsAndAtomicRoundTripPersistence() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let store = DrivePreferencesStore(layout: layout)

    let defaults = store.load()
    XCTAssertTrue(defaults.updateCheckEnabled)
    XCTAssertTrue(defaults.launchAtLoginEnabled)
    XCTAssertTrue(defaults.notificationsEnabled)
    XCTAssertFalse(defaults.includePrereleases)
    XCTAssertNil(defaults.customCABookmarkBase64)
    XCTAssertNil(defaults.cliInstallDirectoryPath)

    let updated = try store.setUpdateCheckEnabled(false, now: "2026-12-24T12:00:00Z")
    XCTAssertFalse(updated.updateCheckEnabled)
    XCTAssertEqual(updated.updatedAt, "2026-12-24T12:00:00Z")

    _ = try store.setLaunchAtLoginEnabled(false, now: "2026-12-24T12:01:00Z")
    _ = try store.setNotificationsEnabled(false, now: "2026-12-24T12:02:00Z")
    _ = try store.setIncludePrereleases(true, now: "2026-12-24T12:03:00Z")
    _ = try store.setCustomCABookmarkBase64("Ym9va21hcms=", now: "2026-12-24T12:04:00Z")
    _ = try store.setCLIInstallDirectoryPath("/usr/local/bin", now: "2026-12-24T12:05:00Z")

    let reloaded = try store.loadChecked()
    XCTAssertFalse(reloaded.updateCheckEnabled)
    XCTAssertFalse(reloaded.launchAtLoginEnabled)
    XCTAssertFalse(reloaded.notificationsEnabled)
    XCTAssertTrue(reloaded.includePrereleases)
    XCTAssertEqual(reloaded.customCABookmarkBase64, "Ym9va21hcms=")
    XCTAssertEqual(reloaded.cliInstallDirectoryPath, "/usr/local/bin")

    // Verify wire JSON keys & backup exclusion.
    let raw = try Data(contentsOf: layout.preferencesURL)
    let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: raw) as? [String: Any])
    XCTAssertEqual(obj["schema_version"] as? Int, 1)
    XCTAssertEqual(obj["update_check_enabled"] as? Bool, false)
    XCTAssertEqual(obj["launch_at_login_enabled"] as? Bool, false)
    XCTAssertEqual(obj["notifications_enabled"] as? Bool, false)
    XCTAssertEqual(obj["include_prereleases"] as? Bool, true)
    XCTAssertEqual(obj["custom_ca_bookmark_base64"] as? String, "Ym9va21hcms=")
    XCTAssertEqual(obj["cli_install_directory_path"] as? String, "/usr/local/bin")

    let values = try layout.preferencesURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
    XCTAssertEqual(values.isExcludedFromBackup, true)
  }

  func testCorruptedPreferencesFailCheckedReadsAndRecoverViaQuarantine() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let store = DrivePreferencesStore(layout: layout)

    try FileManager.default.createDirectory(at: layout.rootDirectoryURL, withIntermediateDirectories: true)
    try Data("{bad-json".utf8).write(to: layout.preferencesURL)

    if case .corrupted = store.readStatus() {
      // expected
    } else {
      XCTFail("Expected .corrupted readStatus")
    }

    XCTAssertThrowsError(try store.loadChecked())
    // Fail-safe fallback for `load()` still disables nothing silently — wait:
    // check `load()` returns defaults when unreadable while `loadChecked()` throws.
    let quarantined = try store.quarantineCorruptedFile(token: "bad1")
    XCTAssertNotNil(quarantined)
    XCTAssertEqual(store.readStatus(), .missing)
    let fresh = try store.setUpdateCheckEnabled(false, now: "2026-12-24T12:10:00Z")
    XCTAssertFalse(fresh.updateCheckEnabled)
  }
}
