import AppKit
import OutpostDriveAppUI
import OutpostDriveMacCore

@main
struct OutpostDriveAppMain {
  @MainActor
  private static let appDelegate = OutpostDriveAppDelegate()

  @MainActor
  static func main() {
    let app = NSApplication.shared
    app.delegate = appDelegate
    app.setActivationPolicy(.accessory)
    app.run()
  }
}

@MainActor
final class OutpostDriveAppDelegate: NSObject, NSApplicationDelegate {
  private var runtime: OutpostDriveAppRuntime?
  private var statusItemController: MenuBarStatusItemController?
  private var activePopoverViewModel: OfflineManagerViewModel?
  private var pendingInitialTab: OpenUITab = .status
  private var pendingHighlightItemId: String?
  private var pendingLaunchURLs: [URL] = []

  func applicationDidFinishLaunching(_ notification: Notification) {
    let runtime: OutpostDriveAppRuntime
    do {
      runtime = try OutpostDriveAppRuntime.makeProduction(
        bundle: .main,
        onModalPanelStateChanged: { [weak self] presented in
          self?.statusItemController?.setModalPanelPresented(presented)
        }
      )
    } catch {
      NSLog("Outpost Drive failed to initialize runtime: %@", error.localizedDescription)
      let alert = NSAlert()
      alert.alertStyle = .critical
      alert.messageText = "Outpost Drive Could Not Start"
      alert.informativeText = error.localizedDescription
      alert.addButton(withTitle: "Quit")
      NSApplication.shared.activate(ignoringOtherApps: true)
      alert.runModal()
      NSApplication.shared.terminate(nil)
      return
    }
    self.runtime = runtime

    let popoverController = LazyPopoverController(
      contentBuilder: { [weak self, weak runtime] in
        guard let self, let runtime else {
          return NSViewController()
        }
        let vm = OfflineManagerViewModel(
          runtime: runtime,
          initialTab: self.pendingInitialTab,
          highlightedItemId: self.pendingHighlightItemId
        )
        self.pendingInitialTab = .status
        self.pendingHighlightItemId = nil
        self.activePopoverViewModel = vm
        return OfflineManagerPopoverFactory.makeHostingController(
          viewModel: vm,
          onQuitRequested: {
            NSApplication.shared.terminate(nil)
          }
        )
      },
      onTeardown: { [weak self] in
        self?.activePopoverViewModel?.cancelTransientTasks()
        self?.activePopoverViewModel = nil
      }
    )

    let statusItemController = MenuBarStatusItemController(
      popoverController: popoverController,
      onBeforeOpen: { [weak self] requestedTab, itemId in
        guard let self else { return }
        if let requestedTab {
          if let activeVM = self.activePopoverViewModel {
            Task { await activeVM.selectTab(requestedTab, highlightItemId: itemId) }
          } else {
            self.pendingInitialTab = requestedTab
            self.pendingHighlightItemId = itemId
          }
        }
      }
    )
    self.statusItemController = statusItemController

    runtime.onStatusUpdated = { [weak self] snapshot in
      self?.statusItemController?.apply(presentation: .from(snapshot: snapshot))
      self?.activePopoverViewModel?.applyStatusSnapshot(snapshot)
    }
    runtime.onCacheUpdated = { [weak self] cacheSnapshot in
      self?.activePopoverViewModel?.applyCacheSnapshot(cacheSnapshot)
    }
    runtime.onUpdateStatusChanged = { [weak self] updateStatus in
      self?.activePopoverViewModel?.applyUpdateStatus(updateStatus)
    }
    runtime.onSignInStateChanged = { [weak self] signInState in
      self?.activePopoverViewModel?.applySignInState(signInState)
    }
    runtime.onPreservedDirtyBannerChanged = { [weak self] banner in
      self?.activePopoverViewModel?.applyPreservedDirtyBanner(banner)
    }
    runtime.onOpenUIRequested = { [weak self] tab, itemId in
      self?.statusItemController?.openPopover(selectingTab: tab, itemId: itemId)
    }

    runtime.start()

    if !pendingLaunchURLs.isEmpty {
      let queued = pendingLaunchURLs
      pendingLaunchURLs.removeAll()
      for url in queued {
        Task { @MainActor in
          _ = await runtime.handleIncomingURL(url)
        }
      }
    }
  }

  func application(_ application: NSApplication, open urls: [URL]) {
    guard let runtime else {
      pendingLaunchURLs.append(contentsOf: urls)
      return
    }
    for url in urls {
      Task { @MainActor in
        _ = await runtime.handleIncomingURL(url)
      }
    }
  }

  func applicationWillTerminate(_ notification: Notification) {
    activePopoverViewModel?.cancelTransientTasks()
    activePopoverViewModel = nil
    statusItemController?.closePopover()
    runtime?.stop()
  }
}
