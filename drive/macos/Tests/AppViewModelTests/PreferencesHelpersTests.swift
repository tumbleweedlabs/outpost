import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import XCTest
@testable import OutpostDriveAppUI

final class PreferencesHelpersTests: XCTestCase {
  private var tempDir: URL!
  private var layout: OutpostDriveAppGroupLayout!
  private var preferencesStore: DrivePreferencesStore!
  private var customCAStore: OutpostDriveCustomCAStore!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-app-ui-prefs-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    preferencesStore = DrivePreferencesStore(layout: layout)
    customCAStore = OutpostDriveCustomCAStore(layout: layout)
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: tempDir)
  }

  // MARK: - Launch at Login (SMAppService.mainApp)

  func testLaunchAtLoginRegistersByDefaultOnStartup() {
    let service = MockLaunchAtLoginManager(status: .notRegistered)
    let coordinator = LaunchAtLoginCoordinator(
      service: service,
      preferencesStore: preferencesStore
    )

    let outcome = coordinator.reconcileOnLaunch()
    XCTAssertEqual(outcome.status, .enabled)
    XCTAssertNil(outcome.errorMessage)
    XCTAssertEqual(service.registerCallCount, 1)
    XCTAssertEqual(service.unregisterCallCount, 0)
    XCTAssertTrue(preferencesStore.load().launchAtLoginEnabled)

    // `.notFound` status also attempts registration when launchAtLoginEnabled is true (M6).
    let notFoundService = MockLaunchAtLoginManager(status: .notFound)
    let notFoundCoordinator = LaunchAtLoginCoordinator(
      service: notFoundService,
      preferencesStore: preferencesStore
    )
    let notFoundOutcome = notFoundCoordinator.reconcileOnLaunch()
    XCTAssertEqual(notFoundOutcome.status, .enabled)
    XCTAssertEqual(notFoundService.registerCallCount, 1)
  }

  func testLaunchAtLoginRespectsOptOutPreferenceOnStartup() throws {
    try preferencesStore.setLaunchAtLoginEnabled(false)
    let service = MockLaunchAtLoginManager(status: .enabled)
    let coordinator = LaunchAtLoginCoordinator(
      service: service,
      preferencesStore: preferencesStore
    )

    let outcome = coordinator.reconcileOnLaunch()
    XCTAssertEqual(outcome.status, .notRegistered)
    XCTAssertNil(outcome.errorMessage)
    XCTAssertEqual(service.registerCallCount, 0)
    XCTAssertEqual(service.unregisterCallCount, 1)
  }

  func testLaunchAtLoginToggleUpdatesServiceAndPersistsPreference() throws {
    let service = MockLaunchAtLoginManager(status: .enabled)
    let coordinator = LaunchAtLoginCoordinator(
      service: service,
      preferencesStore: preferencesStore
    )

    let disabledStatus = try coordinator.setEnabled(false)
    XCTAssertEqual(disabledStatus, .notRegistered)
    XCTAssertEqual(service.unregisterCallCount, 1)
    XCTAssertFalse(preferencesStore.load().launchAtLoginEnabled)

    let enabledStatus = try coordinator.setEnabled(true)
    XCTAssertEqual(enabledStatus, .enabled)
    XCTAssertEqual(service.registerCallCount, 1)
    XCTAssertTrue(preferencesStore.load().launchAtLoginEnabled)
  }

  // MARK: - CLI Install Helper (Contents/MacOS/outpost-drive)

  func testCLIInstallHelperResolvesBareInBundleExecutableAndShellEscapesCommand() {
    let appBundleURL = URL(fileURLWithPath: "/Applications/Outpost Drive.app", isDirectory: true)
    let cliBinaryURL = CLIInstallHelper.bundledCLIBinaryURL(appBundleURL: appBundleURL)
    XCTAssertEqual(
      cliBinaryURL.path,
      "/Applications/Outpost Drive.app/Contents/MacOS/outpost-drive"
    )
    XCTAssertFalse(cliBinaryURL.path.contains("Contents/Helpers/outpost-drive.app"))

    let cmd = CLIInstallHelper.copyableSymlinkCommand(
      cliBinaryURL: cliBinaryURL,
      destinationDirectory: "/usr/local/bin"
    )
    XCTAssertEqual(
      cmd,
      "ln -sfn '/Applications/Outpost Drive.app/Contents/MacOS/outpost-drive' '/usr/local/bin/outpost-drive'"
    )

    // Single quotes in paths are safely POSIX-escaped.
    let quotedURL = URL(fileURLWithPath: "/Users/o'neil/Applications/Outpost Drive.app/Contents/MacOS/outpost-drive")
    let escapedCmd = CLIInstallHelper.copyableSymlinkCommand(
      cliBinaryURL: quotedURL,
      destinationDirectory: "/usr/local/bin"
    )
    XCTAssertEqual(
      escapedCmd,
      "ln -sfn '/Users/o'\"'\"'neil/Applications/Outpost Drive.app/Contents/MacOS/outpost-drive' '/usr/local/bin/outpost-drive'"
    )
  }

  func testCLIInstallHelperCreatesSymlinkWithSecurityScopeAndRefusesRegularFileConflict() throws {
    let fakeBundle = tempDir.appendingPathComponent("Outpost Drive.app", isDirectory: true)
    let cliBinaryURL = CLIInstallHelper.bundledCLIBinaryURL(appBundleURL: fakeBundle)
    try FileManager.default.createDirectory(
      at: cliBinaryURL.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    try Data("#!/bin/sh\necho outpost-drive\n".utf8).write(to: cliBinaryURL)

    let binDir = tempDir.appendingPathComponent("user-bin", isDirectory: true)
    try FileManager.default.createDirectory(at: binDir, withIntermediateDirectories: true)

    let accessor = RecordingSecurityAccessor()
    let installedLink = try CLIInstallHelper.installSymlink(
      inDirectory: binDir,
      cliBinaryURL: cliBinaryURL,
      preferencesStore: preferencesStore,
      securityAccessor: accessor
    )

    XCTAssertEqual(installedLink.path, binDir.appendingPathComponent("outpost-drive").path)
    XCTAssertEqual(accessor.startedPaths, [binDir.path])
    XCTAssertEqual(accessor.stoppedPaths, [binDir.path])
    XCTAssertEqual(preferencesStore.load().cliInstallDirectoryPath, binDir.path)

    let status = CLIInstallHelper.inspectStatus(inDirectory: binDir, expectedTargetURL: cliBinaryURL)
    XCTAssertEqual(status, .installed(symlinkURL: installedLink))

    // Replacing an existing symlink succeeds cleanly.
    let reinstalled = try CLIInstallHelper.installSymlink(
      inDirectory: binDir,
      cliBinaryURL: cliBinaryURL,
      preferencesStore: preferencesStore,
      securityAccessor: accessor
    )
    XCTAssertEqual(reinstalled.path, installedLink.path)

    // Refuses to clobber a non-symlink regular file.
    let conflictDir = tempDir.appendingPathComponent("conflict-bin", isDirectory: true)
    try FileManager.default.createDirectory(at: conflictDir, withIntermediateDirectories: true)
    let regularFile = conflictDir.appendingPathComponent("outpost-drive")
    try Data("regular file".utf8).write(to: regularFile)

    XCTAssertEqual(
      CLIInstallHelper.inspectStatus(inDirectory: conflictDir, expectedTargetURL: cliBinaryURL),
      .regularFileConflict(path: regularFile.path)
    )
    XCTAssertThrowsError(
      try CLIInstallHelper.installSymlink(
        inDirectory: conflictDir,
        cliBinaryURL: cliBinaryURL,
        preferencesStore: preferencesStore,
        securityAccessor: accessor
      )
    ) { error in
      XCTAssertEqual(error as? CLIInstallError, .regularFileExists(path: regularFile.path))
    }
  }

  // MARK: - Custom CA Picker Helper (Security-Scoped Bookmark + PEM Validation)

  func testCustomCAPickerValidatesImportsStoresBookmarkAndClearsCleanly() throws {
    let validPEM = try generateSelfSignedTestPEM()
    let pemURL = tempDir.appendingPathComponent("corporate-root.pem")
    try Data(validPEM.utf8).write(to: pemURL)

    let accessor = RecordingSecurityAccessor()
    let helper = CustomCAPickerHelper(
      customCAStore: customCAStore,
      preferencesStore: preferencesStore,
      securityAccessor: accessor
    )

    let result = try helper.importPEMFile(at: pemURL)
    XCTAssertEqual(result.document.certificateCount, 1)
    XCTAssertEqual(result.document.sourceFilename, "corporate-root.pem")
    XCTAssertTrue(result.bookmarkStored)
    XCTAssertEqual(accessor.startedPaths, [pemURL.path])
    XCTAssertEqual(accessor.stoppedPaths, [pemURL.path])
    XCTAssertNotNil(preferencesStore.load().customCABookmarkBase64)
    XCTAssertEqual(customCAStore.load()?.sourceFilename, "corporate-root.pem")

    // Invalid PEM throws without overwriting the previously valid certificate.
    let invalidURL = tempDir.appendingPathComponent("broken.pem")
    try Data("not a certificate".utf8).write(to: invalidURL)
    XCTAssertThrowsError(try helper.importPEMFile(at: invalidURL))
    XCTAssertEqual(customCAStore.load()?.sourceFilename, "corporate-root.pem")

    // Clear removes both stored PEM and persisted bookmark.
    try helper.clear()
    XCTAssertNil(customCAStore.load())
    XCTAssertNil(preferencesStore.load().customCABookmarkBase64)
  }

  private func generateSelfSignedTestPEM() throws -> String {
    let keyPath = tempDir.appendingPathComponent("ca.key").path
    let certPath = tempDir.appendingPathComponent("ca.pem").path
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
    proc.arguments = [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", certPath,
      "-days", "1", "-subj", "/CN=OutpostDriveTestCA",
    ]
    proc.standardOutput = Pipe()
    proc.standardError = Pipe()
    try proc.run()
    proc.waitUntilExit()
    XCTAssertEqual(proc.terminationStatus, 0)
    return try String(contentsOfFile: certPath, encoding: .utf8)
  }
}

private final class MockLaunchAtLoginManager: LaunchAtLoginManaging, @unchecked Sendable {
  private let lock = NSLock()
  private var _status: LaunchAtLoginStatus
  private var _registerCount = 0
  private var _unregisterCount = 0

  init(status: LaunchAtLoginStatus) {
    self._status = status
  }

  var status: LaunchAtLoginStatus {
    lock.withLock { _status }
  }

  var registerCallCount: Int {
    lock.withLock { _registerCount }
  }

  var unregisterCallCount: Int {
    lock.withLock { _unregisterCount }
  }

  func register() throws {
    lock.withLock {
      _registerCount += 1
      _status = .enabled
    }
  }

  func unregister() throws {
    lock.withLock {
      _unregisterCount += 1
      _status = .notRegistered
    }
  }
}

private final class RecordingSecurityAccessor: SecurityScopedResourceAccessing, @unchecked Sendable {
  private let lock = NSLock()
  private var _started: [String] = []
  private var _stopped: [String] = []

  var startedPaths: [String] { lock.withLock { _started } }
  var stoppedPaths: [String] { lock.withLock { _stopped } }

  func startAccessing(_ url: URL) -> Bool {
    lock.withLock { _started.append(url.path) }
    return true
  }

  func stopAccessing(_ url: URL) {
    lock.withLock { _stopped.append(url.path) }
  }

  func createBookmarkData(for url: URL) -> Data? {
    Data("bookmark:\(url.path)".utf8)
  }

  func resolveBookmarkData(_ data: Data) -> URL? {
    guard let text = String(data: data, encoding: .utf8), text.hasPrefix("bookmark:") else {
      return nil
    }
    return URL(fileURLWithPath: String(text.dropFirst("bookmark:".count)))
  }
}
