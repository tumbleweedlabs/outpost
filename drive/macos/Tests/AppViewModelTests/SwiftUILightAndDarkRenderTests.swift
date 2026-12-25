import AppKit
import Foundation
import OutpostDriveMacCore
import OutpostFileProviderCore
import SwiftUI
import XCTest
@testable import OutpostDriveAppUI

final class SwiftUILightAndDarkRenderTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-render-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: tempDir)
  }

  @MainActor
  func testAllFiveTabsRenderDistinctGraphiteLightAndDarkAppearances() async throws {
    let harness = try TestRuntimeHarness.make(tempDir: tempDir, signedIn: true)
    defer { harness.runtime.stop() }

    let account = OutpostDriveAccountKey(instanceUrl: "https://outpost.example.com", userId: "user-1")
    try harness.runtime.availableOfflineMarksStore.setMark(
      AvailableOfflineMark(
        itemId: "fld-1",
        itemKind: .folder,
        itemName: "Projects",
        relativePath: "Projects",
        markedAt: "2026-12-24T11:00:00Z",
        markedBy: .app
      ),
      account: account
    )
    let hold = TrashImpactHoldRecord(
      holdId: "hold-render-1",
      itemId: "doc-1",
      itemKind: .file,
      itemName: "Roadmap.pdf",
      itemPath: "Projects/Roadmap.pdf",
      activeShareLinks: [
        TrashImpactShareLinkSummary(shareId: "sh-1", label: "External review", itemId: "doc-1"),
      ],
      affectedShareCount: 1,
      createdAt: "2026-12-24T11:30:00Z",
      updatedAt: "2026-12-24T11:30:00Z"
    )
    try harness.runtime.trashHoldStore.upsertHold(hold, account: account, now: "2026-12-24T11:30:00Z")

    let vm = OfflineManagerViewModel(runtime: harness.runtime)
    await vm.refreshAll()
    vm.shares = [
      DriveShareLink(
        id: "sh-1",
        itemId: "doc-1",
        itemName: "Roadmap.pdf",
        itemPath: "Projects/Roadmap.pdf",
        label: "External review",
        status: .active,
        url: "/s/demo123",
        canCopy: true,
        passwordProtected: true,
        viewCount: 7,
        createdAt: "2026-12-24T10:00:00Z",
        updatedAt: "2026-12-24T10:00:00Z"
      ),
    ]
    vm.sharesLoaded = true

    let snapshotDir = ProcessInfo.processInfo.environment["OUTPOST_SAVE_SNAPSHOTS_DIR"]

    for tab in OpenUITab.allCases {
      vm.selectedTab = tab
      let lightImage = try renderPopover(viewModel: vm, colorScheme: .light)
      let darkImage = try renderPopover(viewModel: vm, colorScheme: .dark)

      XCTAssertGreaterThanOrEqual(lightImage.width, 420)
      XCTAssertGreaterThanOrEqual(lightImage.height, Int(LazyPopoverController.defaultContentSize.height))
      XCTAssertGreaterThanOrEqual(darkImage.width, 420)
      XCTAssertGreaterThanOrEqual(darkImage.height, Int(LazyPopoverController.defaultContentSize.height))

      let lightCorner = sampleCornerLuminance(lightImage)
      let darkCorner = sampleCornerLuminance(darkImage)
      XCTAssertGreaterThan(
        lightCorner,
        0.85,
        "Expected bright Graphite Light chrome background on \(tab.rawValue), got luminance \(lightCorner)"
      )
      XCTAssertLessThan(
        darkCorner,
        0.15,
        "Expected deep Graphite Dark chrome background on \(tab.rawValue), got luminance \(darkCorner)"
      )
      // Also verify the main content area below the tab bar is non-blank (N1).
      XCTAssertGreaterThan(
        contentAreaLuminanceRange(lightImage),
        0.05,
        "Expected non-blank Light content area on \(tab.rawValue)"
      )
      XCTAssertGreaterThan(
        contentAreaLuminanceRange(darkImage),
        0.05,
        "Expected non-blank Dark content area on \(tab.rawValue)"
      )

      if let snapshotDir, !snapshotDir.isEmpty {
        let dirURL = URL(fileURLWithPath: snapshotDir, isDirectory: true)
        try FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true)
        try savePNG(lightImage, to: dirURL.appendingPathComponent("\(tab.rawValue)-light.png"))
        try savePNG(darkImage, to: dirURL.appendingPathComponent("\(tab.rawValue)-dark.png"))
      }
    }
  }

  @MainActor
  private func renderPopover(
    viewModel: OfflineManagerViewModel,
    colorScheme: ColorScheme
  ) throws -> CGImage {
    let view = OfflineManagerPopoverView(viewModel: viewModel, onQuitRequested: {})
      .environment(\.colorScheme, colorScheme)
    let size = LazyPopoverController.defaultContentSize
    let hosting = NSHostingView(rootView: view)
    hosting.frame = NSRect(origin: .zero, size: size)
    hosting.appearance = NSAppearance(named: colorScheme == .dark ? .darkAqua : .aqua)
    hosting.layoutSubtreeIfNeeded()
    guard let rep = hosting.bitmapImageRepForCachingDisplay(in: hosting.bounds) else {
      throw NSError(domain: "RenderTest", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to create bitmapImageRep"])
    }
    hosting.cacheDisplay(in: hosting.bounds, to: rep)
    guard let image = rep.cgImage else {
      throw NSError(domain: "RenderTest", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to extract CGImage"])
    }
    return image
  }

  private func sampleCornerLuminance(_ image: CGImage) -> Double {
    let rep = NSBitmapImageRep(cgImage: image)
    guard let color = rep.colorAt(x: 4, y: 4)?.usingColorSpace(.sRGB) else {
      return 0.5
    }
    return 0.2126 * Double(color.redComponent)
      + 0.7152 * Double(color.greenComponent)
      + 0.0722 * Double(color.blueComponent)
  }

  private func contentAreaLuminanceRange(_ image: CGImage) -> Double {
    let rep = NSBitmapImageRep(cgImage: image)
    let width = rep.pixelsWide
    let height = rep.pixelsHigh
    let startY = height / 4
    let endY = (height * 3) / 4
    let stepX = max(1, width / 24)
    let stepY = max(1, (endY - startY) / 24)
    var minLum = 1.0
    var maxLum = 0.0
    for y in stride(from: startY, to: endY, by: stepY) {
      for x in stride(from: 12, to: max(13, width - 12), by: stepX) {
        if let color = rep.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) {
          let lum = 0.2126 * Double(color.redComponent)
            + 0.7152 * Double(color.greenComponent)
            + 0.0722 * Double(color.blueComponent)
          minLum = min(minLum, lum)
          maxLum = max(maxLum, lum)
        }
      }
    }
    return max(0.0, maxLum - minLum)
  }

  private func savePNG(_ image: CGImage, to url: URL) throws {
    let rep = NSBitmapImageRep(cgImage: image)
    guard let data = rep.representation(using: .png, properties: [:]) else {
      throw NSError(domain: "RenderTest", code: 2)
    }
    try data.write(to: url)
  }
}
