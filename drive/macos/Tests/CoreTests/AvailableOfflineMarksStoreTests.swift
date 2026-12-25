import Foundation
import XCTest
import OutpostDriveMacCore

final class AvailableOfflineMarksStoreTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-drive-mac-core-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testConfigResolvesInfoPlistAndRejectsNonTeamGroupPrefix() {
    let info: [String: Any] = [
      "OutpostAppGroup": "TEAM123456.com.example.outpost.drive",
      "OutpostKeychainAccessGroup": "TEAM123456.com.example.outpost.drive",
      "OutpostBundleIdentifier": "com.example.outpost.drive",
    ]
    let config = OutpostDriveMacConfig.resolve(infoDictionary: info, environment: [:])
    XCTAssertEqual(config.teamID, "TEAM123456")
    XCTAssertEqual(config.appBundleID, "com.example.outpost.drive")
    XCTAssertEqual(config.extensionBundleID, "com.example.outpost.drive.file-provider")
    XCTAssertEqual(config.cliBundleID, "com.example.outpost.drive.cli")
    XCTAssertEqual(config.appGroupID, "TEAM123456.com.example.outpost.drive")
    XCTAssertEqual(config.keychainAccessGroup, "TEAM123456.com.example.outpost.drive")
    XCTAssertEqual(config.xpcServiceName, "com.example.outpost.drive.control")
    XCTAssertEqual(config.urlScheme, "outpost-drive")
    XCTAssertEqual(config.copyShareLinkActionIdentifier, "com.example.outpost.drive.action.copy-share-link")
    XCTAssertEqual(config.conflictDecorationIdentifier, "com.example.outpost.drive.file-provider.conflict")
    XCTAssertEqual(config.syncErrorDecorationIdentifier, "com.example.outpost.drive.file-provider.sync-error")
    XCTAssertEqual(config.shareLinkDecorationIdentifier, "com.example.outpost.drive.file-provider.share-link")

    // iOS-style `group.*` prefix must NOT be mistaken for a 10-char Apple Team ID.
    let badGroupInfo: [String: Any] = [
      "OutpostAppGroup": "group.com.example.outpost.drive",
      "OutpostBundleIdentifier": "com.example.outpost.drive",
    ]
    let safeConfig = OutpostDriveMacConfig.resolve(infoDictionary: badGroupInfo, environment: [:])
    XCTAssertEqual(safeConfig.teamID, OutpostDriveMacConfig.defaultTeamID)
    XCTAssertEqual(safeConfig.appGroupID, "\(OutpostDriveMacConfig.defaultTeamID).com.example.outpost.drive")
  }

  func testAccountKeyNormalizesInstanceUrlAndProducesStableSlug() {
    let a = OutpostDriveAccountKey(instanceUrl: "HTTPS://Drive.Example.COM///", userId: "user-42")
    let b = OutpostDriveAccountKey(instanceUrl: "https://drive.example.com", userId: "user-42")
    XCTAssertEqual(a, b)
    XCTAssertEqual(a.instanceUrl, "https://drive.example.com")
    XCTAssertEqual(a.storageSlug, b.storageSlug)
    XCTAssertEqual(a.storageSlug.count, 32)
  }

  func testAvailableOfflineMarksRoundTripExactWireFormatAndBackupExclusion() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let store = AvailableOfflineMarksStore(layout: layout)
    let account = OutpostDriveAccountKey(instanceUrl: "https://outpost.example.com", userId: "u-1")

    XCTAssertEqual(store.readStatus(), .missing)
    XCTAssertTrue(store.allMarks().isEmpty)

    let folderMark = AvailableOfflineMark(
      itemId: "dir-notes",
      itemKind: .folder,
      itemName: "Notes",
      relativePath: "Notes",
      markedAt: "2026-12-24T18:00:00Z",
      markedBy: .app
    )
    let fileMark = AvailableOfflineMark(
      itemId: "file-plan",
      itemKind: .file,
      itemName: "Plan.md",
      relativePath: "Projects/Plan.md",
      markedAt: "2026-12-24T18:05:00Z",
      markedBy: .cli
    )

    try store.setMark(folderMark, account: account, now: "2026-12-24T18:00:00Z")
    try store.setMark(fileMark, account: account, now: "2026-12-24T18:05:00Z")

    XCTAssertTrue(store.isMarked(itemId: "dir-notes", forAccount: account))
    XCTAssertTrue(store.isMarked(itemId: "file-plan", forAccount: account))
    XCTAssertFalse(store.isMarked(itemId: "file-other", forAccount: account))
    XCTAssertTrue(try store.isCoveredByMarkChecked(itemId: "file-child", ancestorItemIds: ["root", "dir-notes"], forAccount: account))
    XCTAssertFalse(try store.isCoveredByMarkChecked(itemId: "file-other", ancestorItemIds: ["root", "dir-other"], forAccount: account))

    // Verify wire JSON uses frozen snake_case keys and schema_version == 1.
    let rawData = try Data(contentsOf: layout.availableOfflineMarksURL)
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: rawData) as? [String: Any])
    XCTAssertEqual(json["schema_version"] as? Int, 1)
    XCTAssertEqual(json["updated_at"] as? String, "2026-12-24T18:05:00Z")
    let accountObj = try XCTUnwrap(json["account"] as? [String: Any])
    XCTAssertEqual(accountObj["instance_url"] as? String, "https://outpost.example.com")
    XCTAssertEqual(accountObj["user_id"] as? String, "u-1")
    let marksObj = try XCTUnwrap(json["marks"] as? [String: Any])
    let notesObj = try XCTUnwrap(marksObj["dir-notes"] as? [String: Any])
    XCTAssertEqual(notesObj["item_id"] as? String, "dir-notes")
    XCTAssertEqual(notesObj["item_kind"] as? String, "folder")
    XCTAssertEqual(notesObj["relative_path"] as? String, "Notes")
    XCTAssertEqual(notesObj["marked_by"] as? String, "app")

    // Verify backup exclusion on file.
    let fileValues = try layout.availableOfflineMarksURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
    XCTAssertEqual(fileValues.isExcludedFromBackup, true)

    // Remove one mark and verify the other survives.
    try store.removeMark(itemId: "dir-notes", forAccount: account, now: "2026-12-24T18:10:00Z")
    XCTAssertFalse(store.isMarked(itemId: "dir-notes"))
    XCTAssertTrue(store.isMarked(itemId: "file-plan"))

    try store.clear()
    XCTAssertEqual(store.readStatus(), .missing)
  }

  func testAccountSwitchResetsMarksAndReplaceAllHandlesDuplicatesWithoutTrapping() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let store = AvailableOfflineMarksStore(layout: layout)
    let accountA = OutpostDriveAccountKey(instanceUrl: "https://a.example.com", userId: "u-a")
    let accountB = OutpostDriveAccountKey(instanceUrl: "https://b.example.com", userId: "u-b")

    let markA = AvailableOfflineMark(
      itemId: "file-a",
      itemKind: .file,
      itemName: "A.md",
      relativePath: "A.md",
      markedAt: "2026-12-24T18:00:00Z",
      markedBy: .app
    )
    try store.setMark(markA, account: accountA, now: "2026-12-24T18:00:00Z")
    // Account-scoped reads never leak account A's marks to account B.
    XCTAssertFalse(store.isMarked(itemId: "file-a", forAccount: accountB))
    XCTAssertTrue(store.allMarks(forAccount: accountB).isEmpty)

    // Writing with account B resets account A's entries instead of carrying them over.
    let markB = AvailableOfflineMark(
      itemId: "file-b",
      itemKind: .file,
      itemName: "B.md",
      relativePath: "B.md",
      markedAt: "2026-12-24T18:01:00Z",
      markedBy: .cli
    )
    try store.setMark(markB, account: accountB, now: "2026-12-24T18:01:00Z")
    XCTAssertFalse(store.isMarked(itemId: "file-a"))
    XCTAssertTrue(store.isMarked(itemId: "file-b", forAccount: accountB))

    // Duplicate item IDs in replaceAll keep latest instead of trapping.
    let markBUpdated = AvailableOfflineMark(
      itemId: "file-b",
      itemKind: .file,
      itemName: "B-renamed.md",
      relativePath: "B-renamed.md",
      markedAt: "2026-12-24T18:02:00Z",
      markedBy: .cli
    )
    try store.replaceAll([markB, markBUpdated], account: accountB, now: "2026-12-24T18:02:00Z")
    XCTAssertEqual(store.mark(itemId: "file-b")?.itemName, "B-renamed.md")
  }

  func testCorruptedMarksThrowOnCheckedReadsAndRecoverViaQuarantine() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let store = AvailableOfflineMarksStore(layout: layout)
    try FileManager.default.createDirectory(at: layout.rootDirectoryURL, withIntermediateDirectories: true)

    try Data("not-json".utf8).write(to: layout.availableOfflineMarksURL)
    if case .corrupted = store.readStatus() {
      // Expected
    } else {
      XCTFail("Expected .corrupted for invalid JSON")
    }
    XCTAssertThrowsError(try store.isMarkedChecked(itemId: "dir-notes"))
    XCTAssertThrowsError(try store.isCoveredByMarkChecked(itemId: "file-1", ancestorItemIds: ["dir-notes"]))

    // Quarantine moves the corrupted file aside so subsequent writes recover cleanly.
    let quarantined = try store.quarantineCorruptedFile(token: "test-1")
    XCTAssertNotNil(quarantined)
    XCTAssertTrue(FileManager.default.fileExists(atPath: quarantined!.path))
    XCTAssertEqual(store.readStatus(), .missing)

    let mark = AvailableOfflineMark(
      itemId: "file-recovered",
      itemKind: .file,
      itemName: "Recovered.md",
      relativePath: "Recovered.md",
      markedAt: "2026-12-24T18:05:00Z"
    )
    try store.setMark(mark, now: "2026-12-24T18:05:00Z")
    XCTAssertTrue(try store.isMarkedChecked(itemId: "file-recovered"))

    // Unsupported schema_version also reports .corrupted and throws on checked reads.
    let unsupported = """
    {"schema_version":99,"updated_at":"2026-12-24T18:00:00Z","marks":{}}
    """
    try Data(unsupported.utf8).write(to: layout.availableOfflineMarksURL)
    if case .corrupted(let reason) = store.readStatus() {
      XCTAssertTrue(reason.contains("99"))
    } else {
      XCTFail("Expected .corrupted for unsupported schema_version")
    }
    XCTAssertThrowsError(try store.loadChecked())
  }
}
