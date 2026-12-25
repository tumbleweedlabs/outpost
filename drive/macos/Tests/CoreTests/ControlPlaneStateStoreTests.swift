import Foundation
import XCTest
import OutpostDriveMacCore

final class ControlPlaneStateStoreTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-control-plane-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testControlStatePauseResumeCompatibilityLockBookmarkAndFailClosedOnCorruption() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let store = ControlStateStore(layout: layout)

    XCTAssertFalse(store.isPaused())
    XCTAssertFalse(store.isLocked())

    try store.setPaused(true, by: .cli, reason: "User paused sync", now: "2026-12-24T18:20:00Z")
    XCTAssertTrue(store.isPaused())

    let compat = DriveCompatibilityState(
      status: .updateSoon,
      clientProtocolRevision: 1,
      serverMinProtocolRevision: 1,
      serverWarnProtocolRevision: 2,
      message: "Please update Outpost Drive soon.",
      recordedAt: "2026-12-24T18:21:00Z"
    )
    try store.setCompatibility(compat, now: "2026-12-24T18:21:00Z")
    XCTAssertEqual(store.load()?.compatibilityState, compat)

    let lock = DriveAccountLockState(
      isLocked: true,
      instanceUrl: "https://outpost.example.com",
      userId: "u-9",
      reason: "password_changed",
      preservedDirtyPath: "/Users/test/Library/Group Containers/preserved",
      preservedDirtyBookmarkBase64: "Ym9va21hcmstZGF0YQ==",
      lockedAt: "2026-12-24T18:22:00Z"
    )
    try store.setLockState(lock, now: "2026-12-24T18:22:00Z")
    XCTAssertTrue(store.isLocked())
    XCTAssertEqual(store.load()?.lockState, lock)

    // Verify wire JSON keys including security-scoped bookmark field.
    let rawData = try Data(contentsOf: layout.controlStateURL)
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: rawData) as? [String: Any])
    XCTAssertEqual(json["schema_version"] as? Int, 1)
    let pauseJSON = try XCTUnwrap(json["pause_state"] as? [String: Any])
    XCTAssertEqual(pauseJSON["is_paused"] as? Bool, true)
    XCTAssertEqual(pauseJSON["paused_by"] as? String, "cli")
    let lockJSON = try XCTUnwrap(json["lock_state"] as? [String: Any])
    XCTAssertEqual(lockJSON["preserved_dirty_bookmark_base64"] as? String, "Ym9va21hcmstZGF0YQ==")

    try store.setPaused(false, by: .app, reason: nil, now: "2026-12-24T18:23:00Z")
    XCTAssertFalse(store.isPaused())
    XCTAssertEqual(store.load()?.compatibilityState, compat)
    XCTAssertTrue(store.isLocked())

    // Corrupt or newer-schema control state MUST fail closed (paused == true, locked == true).
    try Data("{broken".utf8).write(to: layout.controlStateURL)
    XCTAssertTrue(store.isPaused())
    XCTAssertTrue(store.isLocked())
    XCTAssertThrowsError(try store.loadChecked())
  }

  func testStatusSnapshotAndDiagnosticsSnapshotRoundTrip() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let statusStore = StatusSnapshotStore(layout: layout)
    let diagStore = DiagnosticsSnapshotStore(layout: layout)

    let account = OutpostDriveAccountKey(instanceUrl: "https://outpost.example.com", userId: "u-1")
    let status = DriveStatusSnapshot(
      capturedAt: "2026-12-24T18:25:00Z",
      account: account,
      connectionState: .syncing,
      mountpoint: "/Users/test/Library/CloudStorage/OutpostDrive-OutpostDrive",
      sseConnected: true,
      isPaused: false,
      pendingChangesCount: 2,
      conflictsCount: 1,
      trashHoldsCount: 1,
      materializedBytes: 4_194_304,
      availableOfflineBytes: 1_048_576,
      availableOfflineCount: 3,
      transfers: DriveTransferSummary(activeUploads: 1, activeDownloads: 0, completedBytes: 512, totalBytes: 2048),
      compatibility: nil,
      updateNotice: DriveUpdateNotice(
        latestVersion: "1.1.0",
        releaseUrl: "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v1.1.0",
        checkedAt: "2026-12-24T18:00:00Z"
      ),
      lastSyncAt: "2026-12-24T18:24:00Z",
      lastError: nil
    )
    try statusStore.write(status)
    XCTAssertEqual(statusStore.load(), status)

    let rawStatus = try Data(contentsOf: layout.statusSnapshotURL)
    let statusJSON = try XCTUnwrap(JSONSerialization.jsonObject(with: rawStatus) as? [String: Any])
    XCTAssertEqual(statusJSON["connection_state"] as? String, "syncing")
    XCTAssertEqual(statusJSON["materialized_bytes"] as? Int64, 4_194_304)
    XCTAssertEqual(statusJSON["available_offline_bytes"] as? Int64, 1_048_576)

    let report = DriveDiagnosticsReport(
      capturedAt: "2026-12-24T18:25:00Z",
      appVersion: "0.1.0",
      appGroupId: "89YC3TME7T.com.tumbleweedlabs.outpost.drive",
      keychainAccessGroup: "89YC3TME7T.com.tumbleweedlabs.outpost.drive",
      domainIdentifier: "com.tumbleweedlabs.outpost.drive.domain",
      supportsSyncingTrash: false,
      checks: [
        DiagnosticCheckItem(name: "app_group", status: .pass, message: "Read/write verified"),
        DiagnosticCheckItem(name: "keychain", status: .pass, message: "Data Protection Keychain verified"),
        DiagnosticCheckItem(name: "extension_xpc", status: .pass, message: "Restricted XPC responded"),
      ],
      overallOk: true
    )
    try diagStore.write(report)
    XCTAssertEqual(diagStore.load(), report)
  }

  func testOpenUIRequestWriteAndConsumeOnce() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let store = OpenUIRequestStore(layout: layout)

    XCTAssertNil(try store.consumeIfPending(now: "2026-12-24T18:30:00Z"))
    XCTAssertEqual(store.readStatus(), .missing)

    let request = OpenUIRequest(
      requestId: "open-1",
      tab: .shares,
      itemId: "file-deck",
      requestedAt: "2026-12-24T18:30:00Z"
    )
    try store.writeRequest(request)

    let raw = try Data(contentsOf: layout.openUIRequestURL)
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: raw) as? [String: Any])
    XCTAssertEqual(json["schema_version"] as? Int, 1)
    XCTAssertEqual(json["tab"] as? String, "shares")
    XCTAssertEqual(json["item_id"] as? String, "file-deck")

    let firstConsume = try store.consumeIfPending(now: "2026-12-24T18:30:01Z")
    XCTAssertEqual(firstConsume?.requestId, "open-1")
    XCTAssertEqual(firstConsume?.tab, .shares)
    XCTAssertEqual(firstConsume?.consumedAt, "2026-12-24T18:30:01Z")

    // Second consume returns nil because the request was already consumed.
    XCTAssertNil(try store.consumeIfPending(now: "2026-12-24T18:30:02Z"))
  }

  func testConcurrentAtomicStoreUpdatesAcrossIndependentStoreInstancesExerciseFlock() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    // Two independent store instances have separate NSLocks and coordinate strictly via POSIX flock.
    let storeA = AvailableOfflineMarksStore(layout: layout)
    let storeB = AvailableOfflineMarksStore(layout: layout)
    let count = 24

    try await withThrowingTaskGroup(of: Void.self) { group in
      for idx in 0..<count {
        let chosenStore = (idx % 2 == 0) ? storeA : storeB
        group.addTask {
          let mark = AvailableOfflineMark(
            itemId: "item-\(idx)",
            itemKind: .file,
            itemName: "file-\(idx).md",
            relativePath: "Folder/file-\(idx).md",
            markedAt: "2026-12-24T18:40:00Z",
            markedBy: (idx % 2 == 0) ? .app : .cli
          )
          try chosenStore.setMark(mark, now: "2026-12-24T18:40:00Z")
        }
      }
      try await group.waitForAll()
    }

    XCTAssertEqual(storeA.allMarks().count, count)
    XCTAssertEqual(storeB.allMarks().count, count)
    for idx in 0..<count {
      XCTAssertTrue(storeA.isMarked(itemId: "item-\(idx)"))
    }
  }
}
