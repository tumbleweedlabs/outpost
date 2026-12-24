import Foundation
import XCTest
import OutpostDriveMacCore

final class TrashHoldStoreTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-trash-hold-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testStageTrashImpactHoldAndConfirmRequiresHoldIdEtagAndConfirmedShareSubset() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let store = TrashHoldStore(layout: layout)
    let account = OutpostDriveAccountKey(instanceUrl: "https://outpost.example.com", userId: "u-7")

    let share = TrashImpactShareLinkSummary(
      shareId: "share-abc",
      label: "Client Review",
      itemId: "dir-proposal",
      itemPath: "Work/Proposal",
      expiresAt: "2027-01-01T00:00:00Z"
    )
    let hold = TrashImpactHoldRecord(
      holdId: "hold-1",
      itemId: "dir-proposal",
      itemKind: .folder,
      itemName: "Proposal",
      itemPath: "Work/Proposal",
      expectedWriteEtag: "etag-v2",
      activeShareLinks: [share],
      affectedShareCount: 1,
      createdAt: "2026-12-24T18:00:00Z",
      updatedAt: "2026-12-24T18:00:00Z"
    )

    try store.upsertHold(hold, account: account, now: "2026-12-24T18:00:00Z")
    XCTAssertEqual(store.hold(forItemId: "dir-proposal", forAccount: account), hold)
    XCTAssertEqual(store.allHolds(forAccount: account), [hold])
    XCTAssertNil(
      store.pendingConfirmation(
        forItemId: "dir-proposal",
        holdId: "hold-1",
        expectedWriteEtag: "etag-v2",
        activeShareIds: ["share-abc"],
        forAccount: account
      )
    )

    // Verify wire JSON keys (keyed by item_id so at most one active hold exists per item).
    let rawData = try Data(contentsOf: layout.trashHoldsURL)
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: rawData) as? [String: Any])
    XCTAssertEqual(json["schema_version"] as? Int, 1)
    let holds = try XCTUnwrap(json["holds"] as? [String: Any])
    let holdJSON = try XCTUnwrap(holds["dir-proposal"] as? [String: Any])
    XCTAssertEqual(holdJSON["kind"] as? String, "trash_impact_hold")
    XCTAssertEqual(holdJSON["hold_id"] as? String, "hold-1")
    XCTAssertEqual(holdJSON["affected_share_count"] as? Int, 1)

    let intent = TrashHoldConfirmationIntent(
      intentId: "intent-1",
      holdId: "hold-1",
      itemId: "dir-proposal",
      action: .confirmTrashAndRevokeShares,
      expectedWriteEtag: "etag-v2",
      confirmedShareIds: ["share-abc"],
      requestedAt: "2026-12-24T18:02:00Z",
      requestedBy: .app
    )
    try store.setConfirmationIntent(intent, account: account, now: "2026-12-24T18:02:00Z")

    // Stale ETag must NOT match.
    XCTAssertNil(
      store.pendingConfirmation(
        forItemId: "dir-proposal",
        holdId: "hold-1",
        expectedWriteEtag: "etag-v3",
        activeShareIds: ["share-abc"],
        forAccount: account
      )
    )
    // Mismatched holdId must NOT match.
    XCTAssertNil(
      store.pendingConfirmation(
        forItemId: "dir-proposal",
        holdId: "hold-other",
        expectedWriteEtag: "etag-v2",
        activeShareIds: ["share-abc"],
        forAccount: account
      )
    )
    // A newly added Share Link not in confirmedShareIds must NOT be silently revoked.
    XCTAssertFalse(
      store.isTrashConfirmed(
        forItemId: "dir-proposal",
        holdId: "hold-1",
        expectedWriteEtag: "etag-v2",
        activeShareIds: ["share-abc", "share-new"],
        forAccount: account
      )
    )
    // Exact holdId + ETag + activeShareIds subset matches.
    XCTAssertTrue(
      store.isTrashConfirmed(
        forItemId: "dir-proposal",
        holdId: "hold-1",
        expectedWriteEtag: "etag-v2",
        activeShareIds: ["share-abc"],
        forAccount: account
      )
    )

    // Wrong intentId cannot consume the intent.
    XCTAssertNil(
      try store.consumeConfirmation(
        itemId: "dir-proposal",
        intentId: "intent-wrong",
        expectedWriteEtag: "etag-v2",
        forAccount: account,
        now: "2026-12-24T18:03:00Z"
      )
    )
    // Exact intentId consumes atomically and removes both intent and hold cleanly.
    let consumed = try store.consumeConfirmation(
      itemId: "dir-proposal",
      intentId: "intent-1",
      expectedWriteEtag: "etag-v2",
      forAccount: account,
      now: "2026-12-24T18:03:00Z"
    )
    XCTAssertEqual(consumed?.consumedAt, "2026-12-24T18:03:00Z")
    XCTAssertNil(store.hold(forItemId: "dir-proposal"))
    XCTAssertTrue(store.load()?.intents.isEmpty ?? false)
  }

  func testUpsertingReplacementHoldAndRemovingHoldClearStaleIntents() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let store = TrashHoldStore(layout: layout)
    let accountA = OutpostDriveAccountKey(instanceUrl: "https://a.example.com", userId: "u-a")
    let accountB = OutpostDriveAccountKey(instanceUrl: "https://b.example.com", userId: "u-b")

    let hold1 = TrashImpactHoldRecord(
      holdId: "hold-1",
      itemId: "file-contract",
      itemKind: .file,
      itemName: "Contract.pdf",
      expectedWriteEtag: "etag-1",
      activeShareLinks: [],
      affectedShareCount: 1,
      createdAt: "2026-12-24T18:00:00Z",
      updatedAt: "2026-12-24T18:00:00Z"
    )
    try store.upsertHold(hold1, account: accountA, now: "2026-12-24T18:00:00Z")

    let intent1 = TrashHoldConfirmationIntent(
      intentId: "intent-1",
      holdId: "hold-1",
      itemId: "file-contract",
      action: .confirmTrashAndRevokeShares,
      expectedWriteEtag: "etag-1",
      confirmedShareIds: ["sh-1"],
      requestedAt: "2026-12-24T18:01:00Z",
      requestedBy: .cli
    )
    try store.setConfirmationIntent(intent1, account: accountA, now: "2026-12-24T18:01:00Z")

    // Replacing the hold with a new holdId drops the old confirmation intent and keeps 1 hold per item.
    let hold2 = TrashImpactHoldRecord(
      holdId: "hold-2",
      itemId: "file-contract",
      itemKind: .file,
      itemName: "Contract.pdf",
      expectedWriteEtag: "etag-1",
      activeShareLinks: [],
      affectedShareCount: 2,
      createdAt: "2026-12-24T18:02:00Z",
      updatedAt: "2026-12-24T18:02:00Z"
    )
    try store.upsertHold(hold2, account: accountA, now: "2026-12-24T18:02:00Z")
    XCTAssertEqual(store.allHolds(forAccount: accountA).count, 1)
    XCTAssertEqual(store.hold(forItemId: "file-contract")?.holdId, "hold-2")
    XCTAssertFalse(store.isTrashConfirmed(forItemId: "file-contract", expectedWriteEtag: "etag-1", forAccount: accountA))

    // Removing a hold also clears its associated keep_file intent.
    let keepIntent = TrashHoldConfirmationIntent(
      intentId: "intent-keep",
      holdId: "hold-2",
      itemId: "file-contract",
      action: .keepFile,
      expectedWriteEtag: "etag-1",
      confirmedShareIds: [],
      requestedAt: "2026-12-24T18:04:00Z",
      requestedBy: .cli
    )
    try store.setConfirmationIntent(keepIntent, account: accountA, now: "2026-12-24T18:04:00Z")
    try store.removeHold(holdId: "hold-2", forAccount: accountA, now: "2026-12-24T18:04:00Z")
    XCTAssertNil(store.hold(forItemId: "file-contract"))
    XCTAssertTrue(store.load()?.intents.isEmpty ?? false)

    // Account switch resets entries and corrupt files report .corrupted.
    try store.upsertHold(hold2, account: accountA, now: "2026-12-24T18:05:00Z")
    XCTAssertNil(store.hold(forItemId: "file-contract", forAccount: accountB))

    try Data("{bad-json".utf8).write(to: layout.trashHoldsURL)
    if case .corrupted = store.readStatus() {
      // Expected
    } else {
      XCTFail("Expected .corrupted for invalid trash holds JSON")
    }
  }
}
