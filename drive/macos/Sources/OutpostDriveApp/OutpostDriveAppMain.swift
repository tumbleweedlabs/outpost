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
  func applicationDidFinishLaunching(_ notification: Notification) {
    _ = OutpostDriveMacConfig.resolve()
    _ = OutpostDriveAppUIModule.moduleName
  }
}
