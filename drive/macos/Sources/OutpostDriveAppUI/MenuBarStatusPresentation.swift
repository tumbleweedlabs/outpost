import AppKit
import Foundation
import OutpostDriveMacCore

public enum MenuBarIconState: String, Equatable, Sendable, CaseIterable {
  case synced
  case syncing
  case offline
  case conflict
  case locked
  case paused
  case signedOut = "signed_out"
}

/// Pure presentation descriptor for the calm `NSStatusItem` menu-bar icon & tooltip.
public struct MenuBarStatusPresentation: Equatable, Sendable {
  public let iconState: MenuBarIconState
  public let symbolName: String
  public let accessibilityDescription: String
  public let tooltip: String
  public let needsAttention: Bool

  public init(
    iconState: MenuBarIconState,
    symbolName: String,
    accessibilityDescription: String,
    tooltip: String,
    needsAttention: Bool
  ) {
    self.iconState = iconState
    self.symbolName = symbolName
    self.accessibilityDescription = accessibilityDescription
    self.tooltip = tooltip
    self.needsAttention = needsAttention
  }

  public static func from(snapshot: DriveStatusSnapshot?) -> MenuBarStatusPresentation {
    guard let snapshot else {
      return MenuBarStatusPresentation(
        iconState: .signedOut,
        symbolName: "externaldrive",
        accessibilityDescription: "Outpost Drive — Signed out",
        tooltip: "Outpost Drive — Signed out",
        needsAttention: false
      )
    }

    let totalIssues = snapshot.conflictsCount + snapshot.trashHoldsCount
    switch snapshot.connectionState {
    case .locked:
      return MenuBarStatusPresentation(
        iconState: .locked,
        symbolName: "lock.fill",
        accessibilityDescription: "Outpost Drive — Locked",
        tooltip: "Outpost Drive — Locked (sign in to unlock)",
        needsAttention: true
      )

    case .appTooOld:
      return MenuBarStatusPresentation(
        iconState: .conflict,
        symbolName: "externaldrive.badge.exclamationmark",
        accessibilityDescription: "Outpost Drive — Update required",
        tooltip: "Outpost Drive — Update required",
        needsAttention: true
      )

    case .conflict:
      let detail = totalIssues == 1
        ? "1 item needs your decision"
        : "\(totalIssues) items need your decision"
      return MenuBarStatusPresentation(
        iconState: .conflict,
        symbolName: "externaldrive.badge.exclamationmark",
        accessibilityDescription: "Outpost Drive — \(OutpostDriveVocabulary.syncConflict)",
        tooltip: "Outpost Drive — \(OutpostDriveVocabulary.syncConflict) (\(detail))",
        needsAttention: true
      )

    case .error:
      let detail = snapshot.lastError.map { " (\($0))" } ?? ""
      return MenuBarStatusPresentation(
        iconState: .conflict,
        symbolName: "externaldrive.badge.exclamationmark",
        accessibilityDescription: "Outpost Drive — Sync Error",
        tooltip: "Outpost Drive — Sync Error\(detail)",
        needsAttention: true
      )

    case .paused:
      return MenuBarStatusPresentation(
        iconState: .paused,
        symbolName: "pause.circle.fill",
        accessibilityDescription: "Outpost Drive — Paused",
        tooltip: "Outpost Drive — Sync paused",
        needsAttention: false
      )

    case .offline:
      let suffix: String
      if snapshot.pendingChangesCount > 0 {
        let label = snapshot.pendingChangesCount == 1
          ? "1 Pending Change"
          : "\(snapshot.pendingChangesCount) \(OutpostDriveVocabulary.pendingChanges)"
        suffix = " (\(label))"
      } else {
        suffix = ""
      }
      return MenuBarStatusPresentation(
        iconState: .offline,
        symbolName: "externaldrive.badge.xmark",
        accessibilityDescription: "Outpost Drive — Offline",
        tooltip: "Outpost Drive — Offline\(suffix)",
        needsAttention: false
      )

    case .syncing, .connecting:
      let pending = snapshot.pendingChangesCount
      let activeTransfers = snapshot.transfers.activeUploads + snapshot.transfers.activeDownloads
      let suffix: String
      if pending > 0 {
        suffix = pending == 1
          ? " (1 Pending Change)"
          : " (\(pending) \(OutpostDriveVocabulary.pendingChanges))"
      } else if activeTransfers > 0 {
        suffix = activeTransfers == 1 ? " (1 transfer)" : " (\(activeTransfers) transfers)"
      } else {
        suffix = ""
      }
      return MenuBarStatusPresentation(
        iconState: .syncing,
        symbolName: "arrow.triangle.2.circlepath",
        accessibilityDescription: "Outpost Drive — Syncing",
        tooltip: "Outpost Drive — Syncing\(suffix)",
        needsAttention: false
      )

    case .synced:
      return MenuBarStatusPresentation(
        iconState: .synced,
        symbolName: "externaldrive.fill",
        accessibilityDescription: "Outpost Drive — Up to date",
        tooltip: "Outpost Drive — Up to date",
        needsAttention: false
      )

    case .signedOut:
      return MenuBarStatusPresentation(
        iconState: .signedOut,
        symbolName: "externaldrive",
        accessibilityDescription: "Outpost Drive — Signed out",
        tooltip: "Outpost Drive — Signed out",
        needsAttention: false
      )
    }
  }
}

/// Injectable AppKit `NSPopover` seam so lazy instantiation and teardown on close are
/// verified deterministically in `AppViewModelTests` without requiring an active WindowServer.
@MainActor
public protocol PopoverDriving: AnyObject {
  var delegate: NSPopoverDelegate? { get set }
  var contentViewController: NSViewController? { get set }
  var contentSize: NSSize { get set }
  var behavior: NSPopover.Behavior { get set }
  var animates: Bool { get set }
  var isShown: Bool { get }
  func show(relativeTo positioningRect: NSRect, of positioningView: NSView, preferredEdge: NSRectEdge)
  func performClose(_ sender: Any?)
}

extension NSPopover: PopoverDriving {}

/// Manages a lazy-instantiated `NSPopover` that builds its SwiftUI `NSHostingController`
/// ONLY when opened and tears it down completely (`contentViewController = nil`) on
/// `popoverDidClose` so idle menu-bar memory stays minimal.
@MainActor
public final class LazyPopoverController: NSObject, NSPopoverDelegate {
  public static let defaultContentSize = NSSize(width: 448, height: 500)

  private let popover: any PopoverDriving
  private let contentBuilder: () -> NSViewController
  private let onTeardown: (() -> Void)?
  private var modalPanelDepth: Int = 0
  private weak var activeContentController: NSViewController?
  private var lastCloseTimestamp: TimeInterval = 0
  private let monotonicNow: () -> TimeInterval

  public init(
    popoverDriver: (any PopoverDriving)? = nil,
    contentSize: NSSize = LazyPopoverController.defaultContentSize,
    monotonicNow: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
    contentBuilder: @escaping () -> NSViewController,
    onTeardown: (() -> Void)? = nil
  ) {
    let driver = popoverDriver ?? NSPopover()
    self.popover = driver
    self.monotonicNow = monotonicNow
    self.contentBuilder = contentBuilder
    self.onTeardown = onTeardown
    super.init()
    driver.contentSize = contentSize
    driver.behavior = .transient
    driver.animates = true
    driver.delegate = self
  }

  public var isShown: Bool {
    popover.isShown
  }

  public var hasLiveContent: Bool {
    popover.contentViewController != nil
  }

  public func toggle(relativeTo rect: NSRect, of view: NSView, preferredEdge: NSRectEdge = .minY) {
    if popover.isShown {
      close()
    } else if monotonicNow() - lastCloseTimestamp < 0.25 {
      // Ignore the mouse-up from clicking the menu-bar icon that just transiently dismissed the popover.
      return
    } else {
      show(relativeTo: rect, of: view, preferredEdge: preferredEdge)
    }
  }

  public func show(relativeTo rect: NSRect, of view: NSView, preferredEdge: NSRectEdge = .minY) {
    if popover.contentViewController == nil {
      let vc = contentBuilder()
      activeContentController = vc
      popover.contentViewController = vc
    }
    if !popover.isShown {
      popover.show(relativeTo: rect, of: view, preferredEdge: preferredEdge)
    }
  }

  public func close() {
    guard popover.isShown else {
      tearDownContentIfNeeded()
      return
    }
    popover.performClose(nil)
  }

  /// Temporarily switches the popover to `.applicationDefined` while an `NSOpenPanel` or
  /// sheet is active so opening a native macOS file picker does not immediately dismiss the popover.
  public func setModalPanelPresented(_ presented: Bool) {
    if presented {
      modalPanelDepth += 1
    } else {
      modalPanelDepth = max(0, modalPanelDepth - 1)
    }
    popover.behavior = modalPanelDepth > 0 ? .applicationDefined : .transient
  }

  public func popoverWillClose(_ notification: Notification) {
    lastCloseTimestamp = monotonicNow()
  }

  public func popoverDidClose(_ notification: Notification) {
    lastCloseTimestamp = monotonicNow()
    modalPanelDepth = 0
    popover.behavior = .transient
    // Guard against a rapid reopen during close animation tearing down newly shown content.
    guard !popover.isShown else { return }
    tearDownContentIfNeeded()
  }

  private func tearDownContentIfNeeded() {
    guard popover.contentViewController != nil else { return }
    activeContentController = nil
    popover.contentViewController = nil
    onTeardown?()
  }
}

/// Thin AppKit `NSStatusItem` wrapper rendering dynamic calm template SF Symbol icons
/// and driving `LazyPopoverController`.
@MainActor
public final class MenuBarStatusItemController: NSObject {
  private let statusItem: NSStatusItem
  private let popoverController: LazyPopoverController
  private let onBeforeOpen: ((OpenUITab?, String?) -> Void)?

  public init(
    popoverController: LazyPopoverController,
    onBeforeOpen: ((OpenUITab?, String?) -> Void)? = nil
  ) {
    self.statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    self.popoverController = popoverController
    self.onBeforeOpen = onBeforeOpen
    super.init()

    if let button = statusItem.button {
      button.target = self
      button.action = #selector(statusBarButtonClicked(_:))
      button.sendAction(on: [.leftMouseUp, .rightMouseUp])
    }
    apply(presentation: .from(snapshot: nil))
  }

  public func apply(presentation: MenuBarStatusPresentation) {
    guard let button = statusItem.button else { return }
    let config = NSImage.SymbolConfiguration(pointSize: 13.5, weight: .medium)
    if let image = NSImage(
      systemSymbolName: presentation.symbolName,
      accessibilityDescription: presentation.accessibilityDescription
    )?.withSymbolConfiguration(config) {
      image.isTemplate = true
      button.image = image
    }
    button.toolTip = presentation.tooltip
    button.setAccessibilityLabel(presentation.accessibilityDescription)
  }

  public func openPopover(selectingTab tab: OpenUITab? = nil, itemId: String? = nil) {
    guard let button = statusItem.button else { return }
    onBeforeOpen?(tab, itemId)
    NSApplication.shared.activate(ignoringOtherApps: true)
    popoverController.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
  }

  public func closePopover() {
    popoverController.close()
  }

  public func setModalPanelPresented(_ presented: Bool) {
    popoverController.setModalPanelPresented(presented)
  }

  @objc private func statusBarButtonClicked(_ sender: Any?) {
    guard let button = statusItem.button else { return }
    if !popoverController.isShown {
      onBeforeOpen?(nil, nil)
      NSApplication.shared.activate(ignoringOtherApps: true)
    }
    popoverController.toggle(relativeTo: button.bounds, of: button, preferredEdge: .minY)
  }
}
