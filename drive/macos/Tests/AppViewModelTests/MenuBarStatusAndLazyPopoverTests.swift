import AppKit
import XCTest
@testable import OutpostDriveAppUI
import OutpostDriveMacCore

final class MenuBarStatusAndLazyPopoverTests: XCTestCase {
  func testDerivesAllRequiredMenuBarIconStates() {
    func snap(
      _ state: DriveConnectionState,
      pending: Int = 0,
      conflicts: Int = 0,
      trashHolds: Int = 0,
      isPaused: Bool = false
    ) -> DriveStatusSnapshot {
      DriveStatusSnapshot(
        capturedAt: "2026-12-24T12:00:00Z",
        connectionState: state,
        isPaused: isPaused,
        pendingChangesCount: pending,
        conflictsCount: conflicts,
        trashHoldsCount: trashHolds
      )
    }

    let synced = MenuBarStatusPresentation.from(snapshot: snap(.synced))
    XCTAssertEqual(synced.iconState, .synced)
    XCTAssertTrue(synced.tooltip.contains("Up to date"))

    let syncing = MenuBarStatusPresentation.from(snapshot: snap(.syncing, pending: 3))
    XCTAssertEqual(syncing.iconState, .syncing)
    XCTAssertTrue(syncing.tooltip.contains("3 Pending Changes"))

    let offline = MenuBarStatusPresentation.from(snapshot: snap(.offline))
    XCTAssertEqual(offline.iconState, .offline)

    let conflict = MenuBarStatusPresentation.from(snapshot: snap(.conflict, conflicts: 2, trashHolds: 1))
    XCTAssertEqual(conflict.iconState, .conflict)
    XCTAssertTrue(conflict.tooltip.contains("3"))

    let locked = MenuBarStatusPresentation.from(snapshot: snap(.locked))
    XCTAssertEqual(locked.iconState, .locked)
    XCTAssertTrue(locked.tooltip.contains("Locked"))

    let paused = MenuBarStatusPresentation.from(snapshot: snap(.paused, isPaused: true))
    XCTAssertEqual(paused.iconState, .paused)

    let signedOut = MenuBarStatusPresentation.from(snapshot: snap(.signedOut))
    XCTAssertEqual(signedOut.iconState, .signedOut)

    let appTooOld = MenuBarStatusPresentation.from(snapshot: snap(.appTooOld))
    XCTAssertEqual(appTooOld.iconState, .conflict)
    XCTAssertTrue(appTooOld.tooltip.contains("Update required"))

    // Distinct SF symbols for core operational states so users can tell state at a glance.
    let distinctSymbols = Set([
      synced.symbolName,
      syncing.symbolName,
      offline.symbolName,
      conflict.symbolName,
      locked.symbolName,
      paused.symbolName,
    ])
    XCTAssertEqual(distinctSymbols.count, 6)
  }

  @MainActor
  func testLazyPopoverInstantiatesOnOpenAndTearsDownCompletelyOnClose() {
    var buildCount = 0
    var teardownCount = 0
    weak var weakController: NSViewController?

    let popoverDriver = RecordingPopoverDriver()
    let controller = LazyPopoverController(
      popoverDriver: popoverDriver,
      contentBuilder: {
        buildCount += 1
        let vc = NSViewController()
        vc.view = NSView(frame: NSRect(x: 0, y: 0, width: 420, height: 560))
        weakController = vc
        return vc
      },
      onTeardown: {
        teardownCount += 1
      }
    )

    // Before first open: zero view controller allocated (tiny idle memory).
    XCTAssertEqual(buildCount, 0)
    XCTAssertFalse(controller.isShown)
    XCTAssertFalse(controller.hasLiveContent)
    XCTAssertNil(weakController)

    let anchorView = NSView(frame: NSRect(x: 0, y: 0, width: 24, height: 24))
    autoreleasepool {
      controller.show(relativeTo: anchorView.bounds, of: anchorView, preferredEdge: .minY)
      XCTAssertEqual(buildCount, 1)
      XCTAssertTrue(controller.isShown)
      XCTAssertTrue(controller.hasLiveContent)
      XCTAssertNotNil(weakController)
      XCTAssertNotNil(popoverDriver.contentViewController)

      // Dismissing triggers teardown and releases contentViewController.
      popoverDriver.simulateDidClose()
    }

    XCTAssertFalse(controller.isShown)
    XCTAssertFalse(controller.hasLiveContent)
    XCTAssertNil(popoverDriver.contentViewController)
    XCTAssertEqual(teardownCount, 1)
    XCTAssertNil(weakController, "Popover contentViewController must deallocate after close.")

    // Re-opening lazily constructs a fresh view controller.
    controller.show(relativeTo: anchorView.bounds, of: anchorView, preferredEdge: .minY)
    XCTAssertEqual(buildCount, 2)
    XCTAssertTrue(controller.hasLiveContent)
  }

  @MainActor
  func testLazyPopoverSuspendsTransientDismissWhileModalPanelIsOpen() {
    let driver = RecordingPopoverDriver()
    let controller = LazyPopoverController(
      popoverDriver: driver,
      contentBuilder: { NSViewController() }
    )

    XCTAssertEqual(driver.behavior, .transient)
    controller.setModalPanelPresented(true)
    XCTAssertEqual(driver.behavior, .applicationDefined)
    controller.setModalPanelPresented(false)
    XCTAssertEqual(driver.behavior, .transient)
  }

  @MainActor
  func testLazyPopoverDoesNotBounceReopenOnImmediateClickAfterTransientClose() {
    var fakeTime: TimeInterval = 100.0
    var buildCount = 0
    let driver = RecordingPopoverDriver()
    let controller = LazyPopoverController(
      popoverDriver: driver,
      monotonicNow: { fakeTime },
      contentBuilder: {
        buildCount += 1
        return NSViewController()
      }
    )

    let anchorView = NSView(frame: NSRect(x: 0, y: 0, width: 24, height: 24))
    controller.toggle(relativeTo: anchorView.bounds, of: anchorView, preferredEdge: .minY)
    XCTAssertTrue(controller.isShown)
    XCTAssertEqual(buildCount, 1)

    // Transient close fires on mouse-down; mouse-up triggers toggle 50ms later -> must NOT reopen (M8).
    driver.simulateDidClose()
    fakeTime += 0.05
    controller.toggle(relativeTo: anchorView.bounds, of: anchorView, preferredEdge: .minY)
    XCTAssertFalse(controller.isShown)
    XCTAssertEqual(buildCount, 1)

    // Later click (> 0.25s) reopens cleanly.
    fakeTime += 0.5
    controller.toggle(relativeTo: anchorView.bounds, of: anchorView, preferredEdge: .minY)
    XCTAssertTrue(controller.isShown)
    XCTAssertEqual(buildCount, 2)
  }
}

@MainActor
private final class RecordingPopoverDriver: PopoverDriving {
  weak var delegate: NSPopoverDelegate?
  var contentViewController: NSViewController?
  var contentSize: NSSize = .zero
  var behavior: NSPopover.Behavior = .transient
  var animates: Bool = true
  private(set) var isShown: Bool = false

  func show(relativeTo positioningRect: NSRect, of positioningView: NSView, preferredEdge: NSRectEdge) {
    isShown = true
  }

  func performClose(_ sender: Any?) {
    simulateDidClose()
  }

  func simulateDidClose() {
    guard isShown else { return }
    isShown = false
    delegate?.popoverDidClose?(Notification(name: NSPopover.didCloseNotification))
  }
}
