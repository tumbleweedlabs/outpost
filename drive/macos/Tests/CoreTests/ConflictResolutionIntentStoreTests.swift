import Foundation
import XCTest
import OutpostDriveMacCore

final class ConflictResolutionIntentStoreTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-conflict-intent-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testKeepServerIntentSetsShouldFetchContentAndValidatesIntentIdAndTransitions() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let store = ConflictResolutionIntentStore(layout: layout)
    let account = OutpostDriveAccountKey(instanceUrl: "https://outpost.example.com", userId: "u-1")

    let keepServer = ConflictResolutionIntent(
      intentId: "res-1",
      conflictId: "conf-42",
      itemId: "file-notes",
      strategy: .keepServer,
      targetServerWriteEtag: "etag-server-9",
      requestedAt: "2026-12-24T18:10:00Z",
      requestedBy: .app
    )
    XCTAssertTrue(keepServer.shouldFetchContent)
    XCTAssertEqual(keepServer.state, .pending)

    try store.upsertIntent(keepServer, account: account, now: "2026-12-24T18:10:00Z")
    XCTAssertTrue(store.shouldFetchContent(forItemId: "file-notes", forAccount: account))
    XCTAssertFalse(store.shouldFetchContent(forItemId: "file-other", forAccount: account))

    // Verify frozen JSON wire keys.
    let rawData = try Data(contentsOf: layout.conflictResolutionIntentsURL)
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: rawData) as? [String: Any])
    XCTAssertEqual(json["schema_version"] as? Int, 1)
    let intents = try XCTUnwrap(json["intents"] as? [String: Any])
    let entry = try XCTUnwrap(intents["file-notes"] as? [String: Any])
    XCTAssertEqual(entry["strategy"] as? String, "keep_server")
    XCTAssertEqual(entry["should_fetch_content"] as? Bool, true)
    XCTAssertEqual(entry["target_server_write_etag"] as? String, "etag-server-9")
    XCTAssertEqual(entry["state"] as? String, "pending")

    // Stale intentId cannot transition a newer intent.
    XCTAssertNil(try store.markApplied(itemId: "file-notes", intentId: "res-stale", now: "2026-12-24T18:10:03Z"))
    XCTAssertTrue(store.shouldFetchContent(forItemId: "file-notes", forAccount: account))

    // Matching intentId transitions pending -> appliedByExtension -> completed.
    let applied = try store.markApplied(itemId: "file-notes", intentId: "res-1", now: "2026-12-24T18:10:05Z")
    XCTAssertEqual(applied?.state, .appliedByExtension)
    XCTAssertFalse(store.shouldFetchContent(forItemId: "file-notes", forAccount: account))

    let completed = try store.markCompleted(itemId: "file-notes", intentId: "res-1", now: "2026-12-24T18:10:06Z")
    XCTAssertEqual(completed?.state, .completed)

    // Completed intent cannot regress back to appliedByExtension or failed.
    XCTAssertNil(try store.markApplied(itemId: "file-notes", intentId: "res-1", now: "2026-12-24T18:10:07Z"))
    XCTAssertNil(try store.markFailed(itemId: "file-notes", intentId: "res-1", errorMessage: "late", now: "2026-12-24T18:10:08Z"))

    // Pruning terminal intents removes completed/failed entries cleanly.
    try store.pruneTerminalIntents(now: "2026-12-24T18:10:10Z")
    XCTAssertNil(store.intent(forItemId: "file-notes"))
  }

  func testKeepMineKeepBothAccountIsolationAndCorruptStatus() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let store = ConflictResolutionIntentStore(layout: layout)
    let accountA = OutpostDriveAccountKey(instanceUrl: "https://a.example.com", userId: "u-a")
    let accountB = OutpostDriveAccountKey(instanceUrl: "https://b.example.com", userId: "u-b")

    let keepMine = ConflictResolutionIntent(
      intentId: "res-2",
      conflictId: "conf-43",
      itemId: "file-a",
      strategy: .keepMine,
      requestedAt: "2026-12-24T18:11:00Z",
      requestedBy: .cli
    )
    XCTAssertFalse(keepMine.shouldFetchContent)

    let keepBoth = ConflictResolutionIntent(
      intentId: "res-3",
      conflictId: "conf-44",
      itemId: "file-b",
      strategy: .keepBoth,
      targetServerWriteEtag: "etag-server-12",
      conflictCopyFilename: "Plan (Conflict from MacBook 2026-12-24).md",
      requestedAt: "2026-12-24T18:12:00Z",
      requestedBy: .app
    )
    XCTAssertTrue(keepBoth.shouldFetchContent)

    try store.upsertIntent(keepMine, account: accountA, now: "2026-12-24T18:11:00Z")
    try store.upsertIntent(keepBoth, account: accountA, now: "2026-12-24T18:12:00Z")

    XCTAssertFalse(store.shouldFetchContent(forItemId: "file-a", forAccount: accountA))
    XCTAssertTrue(store.shouldFetchContent(forItemId: "file-b", forAccount: accountA))
    XCTAssertFalse(store.shouldFetchContent(forItemId: "file-b", forAccount: accountB))
    XCTAssertEqual(store.intent(forItemId: "file-b")?.conflictCopyFilename, "Plan (Conflict from MacBook 2026-12-24).md")

    let failed = try store.markFailed(
      itemId: "file-b",
      intentId: "res-3",
      errorMessage: "Network unavailable",
      forAccount: accountA,
      now: "2026-12-24T18:12:30Z"
    )
    XCTAssertEqual(failed?.state, .failed)
    XCTAssertEqual(failed?.errorMessage, "Network unavailable")
    XCTAssertFalse(store.shouldFetchContent(forItemId: "file-b"))

    // Account switch resets prior account's intents.
    try store.upsertIntent(keepMine, account: accountB, now: "2026-12-24T18:13:00Z")
    XCTAssertNil(store.intent(forItemId: "file-b"))
    XCTAssertEqual(store.allIntents(forAccount: accountB).count, 1)

    // Corrupt/newer schema reports .corrupted.
    try Data("{\"schema_version\":42,\"updated_at\":\"2026-12-24T18:00:00Z\",\"intents\":{}}".utf8)
      .write(to: layout.conflictResolutionIntentsURL)
    if case .corrupted = store.readStatus() {
      // Expected
    } else {
      XCTFail("Expected .corrupted for unsupported conflict intents schema_version")
    }
  }
}
