import Foundation
import XCTest
import OutpostDriveMacCore

final class ShareLinkHandoffAndXPCTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-share-handoff-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testShareLinkClipboardHandoffSingleDeliveryAndPruneExpired() throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let store = ShareLinkHandoffStore(layout: layout)

    let active = ShareLinkClipboardHandoffRecord(
      handoffId: "ho-1",
      itemId: "file-spec",
      itemName: "Spec.md",
      shareId: "sh-100",
      shareUrl: "https://outpost.example.com/s/abc123",
      createdAt: "2026-12-24T18:00:00Z",
      expiresAt: "2026-12-24T18:10:00Z"
    )
    let expired = ShareLinkClipboardHandoffRecord(
      handoffId: "ho-old",
      itemId: "file-old",
      itemName: "Old.md",
      shareId: "sh-099",
      shareUrl: "https://outpost.example.com/s/old999",
      createdAt: "2026-12-24T17:00:00Z",
      expiresAt: "2026-12-24T17:05:00Z"
    )
    let unparseable = ShareLinkClipboardHandoffRecord(
      handoffId: "ho-bad-date",
      itemId: "file-bad",
      itemName: "Bad.md",
      shareId: "sh-098",
      shareUrl: "https://outpost.example.com/s/bad",
      createdAt: "2026-12-24T18:00:00Z",
      expiresAt: "not-a-date"
    )

    try store.enqueue(expired, now: "2026-12-24T17:00:00Z")
    try store.enqueue(unparseable, now: "2026-12-24T18:00:00Z")
    try store.enqueue(active, now: "2026-12-24T18:00:00Z")

    // Verify frozen JSON wire keys.
    let rawData = try Data(contentsOf: layout.shareLinkHandoffsURL)
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: rawData) as? [String: Any])
    XCTAssertEqual(json["schema_version"] as? Int, 1)
    let records = try XCTUnwrap(json["records"] as? [[String: Any]])
    XCTAssertEqual(records.count, 3)
    XCTAssertEqual(records[2]["handoff_id"] as? String, "ho-1")
    XCTAssertEqual(records[2]["share_url"] as? String, "https://outpost.example.com/s/abc123")
    XCTAssertEqual(records[2]["status"] as? String, "pending")

    // Only unexpired, parseable pending records are returned as of 18:02Z.
    let pending = store.pendingRecords(asOf: "2026-12-24T18:02:00Z")
    XCTAssertEqual(pending, [active])

    // First claim succeeds; second claim (or markFailed) returns nil to prevent duplicate delivery.
    let delivered = try store.markDelivered(handoffId: "ho-1", now: "2026-12-24T18:02:05Z")
    XCTAssertEqual(delivered?.status, .delivered)
    XCTAssertEqual(delivered?.deliveredAt, "2026-12-24T18:02:05Z")
    XCTAssertNil(try store.markDelivered(handoffId: "ho-1", now: "2026-12-24T18:02:06Z"))
    XCTAssertNil(try store.markFailed(handoffId: "ho-1", errorMessage: "late failure", now: "2026-12-24T18:02:07Z"))
    XCTAssertTrue(store.pendingRecords(asOf: "2026-12-24T18:02:10Z").isEmpty)

    try store.pruneExpiredAndDelivered(asOf: "2026-12-24T18:02:10Z", now: "2026-12-24T18:02:10Z")
    XCTAssertEqual(store.load()?.records.count, 0)

    // Corrupt file reports .corrupted.
    try Data("corrupt".utf8).write(to: layout.shareLinkHandoffsURL)
    if case .corrupted = store.readStatus() {
      // Expected
    } else {
      XCTFail("Expected .corrupted for invalid handoff JSON")
    }
  }

  func testRestrictedXPCInterfaceAndJSONEnvelopesRoundTrip() throws {
    let interface = OutpostDriveXPCInterface.makeExtensionInterface()
    XCTAssertEqual(
      NSStringFromProtocol(interface.protocol),
      NSStringFromProtocol(OutpostDriveExtensionXPCProtocol.self)
    )

    let ping = XPCExtensionPingResponse(
      ok: true,
      extensionBundleId: "com.tumbleweedlabs.outpost.drive.file-provider",
      domainIdentifier: "com.tumbleweedlabs.outpost.drive.domain",
      supportsSyncingTrash: false,
      isPaused: false,
      appGroupReadable: true,
      pendingShareLinkHandoffs: 1
    )
    let encoded = try OutpostDriveXPCCodec.encode(ping)
    let decoded = try OutpostDriveXPCCodec.decode(XPCExtensionPingResponse.self, from: encoded)
    XCTAssertEqual(decoded, ping)

    let ack = XPCSimpleAck(ok: true, message: "reloaded")
    let ackEncoded = try OutpostDriveXPCCodec.encode(ack)
    XCTAssertEqual(try OutpostDriveXPCCodec.decode(XPCSimpleAck.self, from: ackEncoded), ack)

    let cred = XPCCredentialFallbackResponse(
      ok: false,
      errorCode: "signed_out",
      message: "No active Outpost Drive session."
    )
    let credEncoded = try OutpostDriveXPCCodec.encode(cred)
    XCTAssertEqual(try OutpostDriveXPCCodec.decode(XPCCredentialFallbackResponse.self, from: credEncoded), cred)
  }

  func testCustomURLBuilderAndParserRoundTripsCopyShareLinkAndOpenUI() throws {
    let shareURL = try XCTUnwrap(
      OutpostDriveCustomURL.copyShareLinkURL(scheme: "outpost-drive", handoffId: "ho-42")
    )
    XCTAssertEqual(shareURL.absoluteString, "outpost-drive://copy-share-link?handoff_id=ho-42")
    XCTAssertEqual(
      OutpostDriveCustomURL.parse(shareURL, expectedScheme: "outpost-drive"),
      .copyShareLink(handoffId: "ho-42")
    )

    let openUIURL = try XCTUnwrap(
      OutpostDriveCustomURL.openUIURL(
        scheme: "outpost-drive",
        tab: .conflicts,
        requestId: "req-9",
        itemId: "file-7"
      )
    )
    XCTAssertEqual(
      OutpostDriveCustomURL.parse(openUIURL, expectedScheme: "outpost-drive"),
      .openUI(tab: .conflicts, requestId: "req-9", itemId: "file-7")
    )

    XCTAssertNil(OutpostDriveCustomURL.parse(URL(string: "https://example.com")!, expectedScheme: "outpost-drive"))
  }
}
