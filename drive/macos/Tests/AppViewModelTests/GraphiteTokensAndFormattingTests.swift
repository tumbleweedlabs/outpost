import XCTest
@testable import OutpostDriveAppUI
import OutpostDriveMacCore

final class GraphiteTokensAndFormattingTests: XCTestCase {
  func testGraphiteLightTokensMatchDesignTokenSourceOfTruth() {
    let light = OutpostGraphitePalette.light
    XCTAssertEqual(light.bgChrome.hexString, "#f1f2f4")
    XCTAssertEqual(light.bgSidebar.hexString, "#f5f6f8")
    XCTAssertEqual(light.bgCanvas.hexString, "#ffffff")
    XCTAssertEqual(light.bgElevated.hexString, "#ffffff")
    XCTAssertEqual(light.bgSubtle.hexString, "#f5f6f8")
    XCTAssertEqual(light.bgCode.hexString, "#f6f7f9")
    XCTAssertEqual(light.textPrimary.hexString, "#111318")
    XCTAssertEqual(light.textSecondary.hexString, "#4b5162")
    XCTAssertEqual(light.textMuted.hexString, "#5d6270")
    XCTAssertEqual(light.accent.hexString, "#2563eb")
    XCTAssertEqual(light.accentText.hexString, "#1d4ed8")
    XCTAssertEqual(light.accentFg.hexString, "#ffffff")
    XCTAssertEqual(light.statusOk.hexString, "#0f7234")
    XCTAssertEqual(light.statusWarn.hexString, "#965204")
    XCTAssertEqual(light.statusErr.hexString, "#bf2121")
  }

  func testGraphiteDarkTokensMatchDesignTokenSourceOfTruth() {
    let dark = OutpostGraphitePalette.dark
    XCTAssertEqual(dark.bgChrome.hexString, "#0b0c0f")
    XCTAssertEqual(dark.bgSidebar.hexString, "#101217")
    XCTAssertEqual(dark.bgCanvas.hexString, "#14161b")
    XCTAssertEqual(dark.bgElevated.hexString, "#1a1d24")
    XCTAssertEqual(dark.bgSubtle.hexString, "#1c1f27")
    XCTAssertEqual(dark.bgCode.hexString, "#0f1116")
    XCTAssertEqual(dark.textPrimary.hexString, "#f1f3f7")
    XCTAssertEqual(dark.textSecondary.hexString, "#a2a8b8")
    XCTAssertEqual(dark.textMuted.hexString, "#9a9eab")
    XCTAssertEqual(dark.accent.hexString, "#3b82f6")
    XCTAssertEqual(dark.accentText.hexString, "#60a5fa")
    XCTAssertEqual(dark.accentFg.hexString, "#000000")
    XCTAssertEqual(dark.statusOk.hexString, "#22c55e")
    XCTAssertEqual(dark.statusWarn.hexString, "#f59e0b")
    XCTAssertEqual(dark.statusErr.hexString, "#f37878")
  }

  func testCanonicalVocabularyConstants() {
    XCTAssertEqual(OutpostDriveVocabulary.appName, "Outpost Drive")
    XCTAssertEqual(OutpostDriveVocabulary.availableOffline, "Available Offline")
    XCTAssertEqual(OutpostDriveVocabulary.freeUpSpace, "Free Up Space")
    XCTAssertEqual(OutpostDriveVocabulary.pendingChanges, "Pending Changes")
    XCTAssertEqual(OutpostDriveVocabulary.syncConflict, "Sync Conflict")
    XCTAssertEqual(OutpostDriveVocabulary.shareLink, "Share Link")
    XCTAssertEqual(OutpostDriveVocabulary.trash, "Trash")
  }

  func testByteFormattingUsesBinaryUnits() {
    XCTAssertEqual(OutpostDriveFormatting.formatBytes(0), "0 B")
    XCTAssertEqual(OutpostDriveFormatting.formatBytes(-50), "0 B")
    XCTAssertEqual(OutpostDriveFormatting.formatBytes(512), "512 B")
    XCTAssertEqual(OutpostDriveFormatting.formatBytes(1024), "1.0 KiB")
    XCTAssertEqual(OutpostDriveFormatting.formatBytes(1536), "1.5 KiB")
    XCTAssertEqual(OutpostDriveFormatting.formatBytes(1024 * 1024 * 5), "5.0 MiB")
    XCTAssertEqual(OutpostDriveFormatting.formatBytes(Int64(2.5 * 1024 * 1024 * 1024)), "2.5 GiB")
  }

  func testDeviceAttributionFormatting() {
    XCTAssertEqual(
      OutpostDriveFormatting.formatDeviceAttribution(deviceName: "MacBook Pro", source: "drive"),
      "MacBook Pro (Outpost Drive)"
    )
    XCTAssertEqual(
      OutpostDriveFormatting.formatDeviceAttribution(deviceName: "Chrome on macOS", source: "web"),
      "Chrome on macOS (Web)"
    )
    XCTAssertEqual(
      OutpostDriveFormatting.formatDeviceAttribution(deviceName: nil, source: "external"),
      "External edit"
    )
    XCTAssertEqual(
      OutpostDriveFormatting.formatDeviceAttribution(deviceName: nil, source: "server"),
      "Outpost server"
    )
    XCTAssertEqual(
      OutpostDriveFormatting.formatDeviceAttribution(deviceName: "Workstation", source: nil),
      "Workstation"
    )
    XCTAssertEqual(
      OutpostDriveFormatting.formatDeviceAttribution(deviceName: nil, source: nil),
      "Unknown device"
    )
  }

  func testConnectionStateLabels() {
    XCTAssertEqual(OutpostDriveFormatting.connectionStateLabel(.synced), "Up to date")
    XCTAssertEqual(OutpostDriveFormatting.connectionStateLabel(.syncing), "Syncing")
    XCTAssertEqual(OutpostDriveFormatting.connectionStateLabel(.offline), "Offline")
    XCTAssertEqual(OutpostDriveFormatting.connectionStateLabel(.paused), "Paused")
    XCTAssertEqual(OutpostDriveFormatting.connectionStateLabel(.conflict), "Sync Conflict")
    XCTAssertEqual(OutpostDriveFormatting.connectionStateLabel(.locked), "Locked")
    XCTAssertEqual(OutpostDriveFormatting.connectionStateLabel(.appTooOld), "Update required")
    XCTAssertEqual(OutpostDriveFormatting.connectionStateLabel(.signedOut), "Signed out")
  }

  func testShareExpiryPresetComputation() {
    let base = Date(timeIntervalSince1970: 1_700_000_000)
    XCTAssertNil(OutpostDriveFormatting.computeShareExpiryISO8601(.never, now: base))
    let in24h = OutpostDriveFormatting.computeShareExpiryISO8601(.hours24, now: base)
    XCTAssertNotNil(in24h)
    let parsed24h = in24h.flatMap(OutpostISO8601.parse)
    XCTAssertEqual(parsed24h?.timeIntervalSince1970 ?? 0, base.timeIntervalSince1970 + 86_400, accuracy: 0.001)

    let in7d = OutpostDriveFormatting.computeShareExpiryISO8601(.days7, now: base)
    let parsed7d = in7d.flatMap(OutpostISO8601.parse)
    XCTAssertEqual(parsed7d?.timeIntervalSince1970 ?? 0, base.timeIntervalSince1970 + 7 * 86_400, accuracy: 0.001)

    let in30d = OutpostDriveFormatting.computeShareExpiryISO8601(.days30, now: base)
    let parsed30d = in30d.flatMap(OutpostISO8601.parse)
    XCTAssertEqual(parsed30d?.timeIntervalSince1970 ?? 0, base.timeIntervalSince1970 + 30 * 86_400, accuracy: 0.001)
  }

  func testShortDisplayPathReplacesHomeDirectory() {
    XCTAssertEqual(
      OutpostDriveFormatting.shortDisplayPath(
        "/Users/alice/Library/CloudStorage/OutpostDrive-OutpostDrive",
        homeDirectoryPath: "/Users/alice"
      ),
      "~/Library/CloudStorage/OutpostDrive-OutpostDrive"
    )
    XCTAssertEqual(
      OutpostDriveFormatting.shortDisplayPath("/Volumes/External/Drive", homeDirectoryPath: "/Users/alice"),
      "/Volumes/External/Drive"
    )
    XCTAssertEqual(
      OutpostDriveFormatting.shortDisplayPath(nil, homeDirectoryPath: "/Users/alice"),
      "Outpost Drive"
    )
  }
}
