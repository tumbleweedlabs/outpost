import Darwin
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import ServiceManagement

// MARK: - Launch at Login (SMAppService.mainApp)

public enum LaunchAtLoginStatus: String, Equatable, Sendable {
  case enabled
  case notRegistered = "not_registered"
  case requiresApproval = "requires_approval"
  case notFound = "not_found"
}

public protocol LaunchAtLoginManaging: Sendable {
  var status: LaunchAtLoginStatus { get }
  func register() throws
  func unregister() throws
}

public struct SystemSMAppServiceLaunchAtLoginManager: LaunchAtLoginManaging {
  public init() {}

  public var status: LaunchAtLoginStatus {
    switch SMAppService.mainApp.status {
    case .enabled:
      return .enabled
    case .notRegistered:
      return .notRegistered
    case .requiresApproval:
      return .requiresApproval
    case .notFound:
      return .notFound
    @unknown default:
      return .notFound
    }
  }

  public func register() throws {
    try SMAppService.mainApp.register()
  }

  public func unregister() throws {
    try SMAppService.mainApp.unregister()
  }
}

/// Coordinates default-on Launch at Login (`SMAppService.mainApp`) with the user's
/// persisted opt-out preference in `DrivePreferencesStore`.
public final class LaunchAtLoginCoordinator: Sendable {
  public let service: LaunchAtLoginManaging
  public let preferencesStore: DrivePreferencesStore

  public init(
    service: LaunchAtLoginManaging = SystemSMAppServiceLaunchAtLoginManager(),
    preferencesStore: DrivePreferencesStore
  ) {
    self.service = service
    self.preferencesStore = preferencesStore
  }

  /// Synchronizes `SMAppService.mainApp` on app launch with `DrivePreferencesStore`
  /// (enabled by default unless the user explicitly opted out).
  @discardableResult
  public func reconcileOnLaunch() -> (status: LaunchAtLoginStatus, errorMessage: String?) {
    let wantEnabled = preferencesStore.load().launchAtLoginEnabled
    let current = service.status
    var errorMessage: String?
    if wantEnabled {
      if current != .enabled && current != .requiresApproval {
        do {
          try service.register()
        } catch {
          errorMessage = error.localizedDescription
        }
      }
    } else {
      if current == .enabled || current == .requiresApproval {
        do {
          try service.unregister()
        } catch {
          errorMessage = error.localizedDescription
        }
      }
    }
    return (service.status, errorMessage)
  }

  @discardableResult
  public func setEnabled(_ enabled: Bool) throws -> LaunchAtLoginStatus {
    if enabled {
      try service.register()
    } else {
      let current = service.status
      if current == .enabled || current == .requiresApproval {
        try service.unregister()
      }
    }
    _ = try preferencesStore.setLaunchAtLoginEnabled(enabled)
    return service.status
  }

  public var currentStatus: LaunchAtLoginStatus {
    service.status
  }
}

// MARK: - Sandbox-Safe CLI Install Helper (Contents/MacOS/outpost-drive)

public enum CLIInstallError: Error, Equatable, LocalizedError, Sendable {
  case cliBinaryMissing(path: String)
  case regularFileExists(path: String)
  case symlinkCreationFailed(String)

  public var errorDescription: String? {
    switch self {
    case .cliBinaryMissing(let path):
      return "Bundled outpost-drive CLI binary was not found at '\(path)'."
    case .regularFileExists(let path):
      return "A non-symlink file already exists at '\(path)'. Remove or rename it first, or choose another folder."
    case .symlinkCreationFailed(let detail):
      return "Could not install outpost-drive symlink: \(detail)"
    }
  }
}

public enum CLIInstallStatus: Equatable, Sendable {
  case installed(symlinkURL: URL)
  case pointingElsewhere(destination: String)
  case regularFileConflict(path: String)
  case notInstalled
}

/// Resolves and installs the `$PATH`-symlinkable CLI target inside `Outpost Drive.app`.
///
/// Per spike #1346 (`drive/macos/README.md`, `drive/macos/project.yml`, and
/// `drive/macos/ci/01-macos-build-and-test.sh`), the `$PATH`-symlinkable target is the
/// bare in-bundle executable `Contents/MacOS/outpost-drive` (which runs self-`execv`
/// on symlink launch so `NSFileProviderManager` and restricted XPC succeed).
public enum CLIInstallHelper {
  public static let cliBinaryName = "outpost-drive"
  public static let defaultInstallDirectory = "/usr/local/bin"

  public static func bundledCLIBinaryURL(appBundleURL: URL = Bundle.main.bundleURL) -> URL {
    appBundleURL
      .appendingPathComponent("Contents", isDirectory: true)
      .appendingPathComponent("MacOS", isDirectory: true)
      .appendingPathComponent(cliBinaryName, isDirectory: false)
  }

  /// POSIX single-quote escaping safe for spaces, quotes, and special characters in paths.
  public static func shellSingleQuoted(_ raw: String) -> String {
    let escaped = raw.replacingOccurrences(of: "'", with: "'\"'\"'")
    return "'\(escaped)'"
  }

  public static func copyableSymlinkCommand(
    cliBinaryURL: URL = bundledCLIBinaryURL(),
    destinationDirectory: String = defaultInstallDirectory
  ) -> String {
    let cleanDir = destinationDirectory.hasSuffix("/") && destinationDirectory.count > 1
      ? String(destinationDirectory.dropLast())
      : destinationDirectory
    let destinationPath = "\(cleanDir)/\(cliBinaryName)"
    return "ln -sfn \(shellSingleQuoted(cliBinaryURL.path)) \(shellSingleQuoted(destinationPath))"
  }

  public static func inspectStatus(
    inDirectory directoryURL: URL,
    expectedTargetURL: URL = bundledCLIBinaryURL(),
    fileManager: FileManager = .default
  ) -> CLIInstallStatus {
    let linkURL = directoryURL.appendingPathComponent(cliBinaryName, isDirectory: false)
    guard let attrs = try? fileManager.attributesOfItem(atPath: linkURL.path) else {
      return .notInstalled
    }
    let fileType = attrs[.type] as? FileAttributeType
    guard fileType == .typeSymbolicLink else {
      return .regularFileConflict(path: linkURL.path)
    }
    guard let destination = try? fileManager.destinationOfSymbolicLink(atPath: linkURL.path) else {
      return .notInstalled
    }
    let resolvedDest = URL(fileURLWithPath: destination, relativeTo: directoryURL).standardizedFileURL.path
    let expectedPath = expectedTargetURL.standardizedFileURL.path
    if resolvedDest == expectedPath {
      return .installed(symlinkURL: linkURL)
    }
    return .pointingElsewhere(destination: destination)
  }

  /// Creates `<directoryURL>/outpost-drive -> <appBundle>/Contents/MacOS/outpost-drive`
  /// inside a user-selected folder from `NSOpenPanel` (acquiring security scope safely),
  /// never clobbering a regular non-symlink file.
  @discardableResult
  public static func installSymlink(
    inDirectory directoryURL: URL,
    cliBinaryURL: URL = bundledCLIBinaryURL(),
    preferencesStore: DrivePreferencesStore? = nil,
    fileManager: FileManager = .default,
    securityAccessor: SecurityScopedResourceAccessing = SystemSecurityScopedResourceAccessor()
  ) throws -> URL {
    let startedScope = securityAccessor.startAccessing(directoryURL)
    defer {
      if startedScope {
        securityAccessor.stopAccessing(directoryURL)
      }
    }

    guard fileManager.fileExists(atPath: cliBinaryURL.path) else {
      throw CLIInstallError.cliBinaryMissing(path: cliBinaryURL.path)
    }

    let linkURL = directoryURL.appendingPathComponent(cliBinaryName, isDirectory: false)
    if let existingAttrs = try? fileManager.attributesOfItem(atPath: linkURL.path) {
      let fileType = existingAttrs[.type] as? FileAttributeType
      guard fileType == .typeSymbolicLink else {
        throw CLIInstallError.regularFileExists(path: linkURL.path)
      }
    }

    // Create temp symlink in the same directory and atomically rename over `linkURL`
    // so an existing symlink is never missing even momentarily on failure.
    let tmpURL = directoryURL.appendingPathComponent(
      ".\(cliBinaryName).\(UUID().uuidString.lowercased()).tmp",
      isDirectory: false
    )
    do {
      try fileManager.createSymbolicLink(
        atPath: tmpURL.path,
        withDestinationPath: cliBinaryURL.standardizedFileURL.path
      )
      if Darwin.rename(tmpURL.path, linkURL.path) != 0 {
        let code = errno
        try? fileManager.removeItem(at: tmpURL)
        throw CLIInstallError.symlinkCreationFailed("Atomic rename failed (errno \(code)).")
      }
    } catch let err as CLIInstallError {
      throw err
    } catch {
      try? fileManager.removeItem(at: tmpURL)
      throw CLIInstallError.symlinkCreationFailed(error.localizedDescription)
    }

    _ = try? preferencesStore?.setCLIInstallDirectoryPath(directoryURL.standardizedFileURL.path)
    return linkURL
  }
}

// MARK: - Custom PEM CA Certificate Helper (Security-Scoped Bookmark)

public struct CustomCAImportResult: Equatable, Sendable {
  public let document: CustomCACertificateDocument
  public let bookmarkStored: Bool

  public init(document: CustomCACertificateDocument, bookmarkStored: Bool) {
    self.document = document
    self.bookmarkStored = bookmarkStored
  }
}

/// Imports a user-picked PEM root CA certificate via `NSOpenPanel` with paired
/// `startAccessingSecurityScopedResource()` / `stopAccessingSecurityScopedResource()`,
/// persists the validated PEM in `OutpostDriveCustomCAStore`, and stores the
/// security-scoped bookmark in `DrivePreferencesStore`.
public final class CustomCAPickerHelper: Sendable {
  public let customCAStore: OutpostDriveCustomCAStore
  public let preferencesStore: DrivePreferencesStore
  public let securityAccessor: SecurityScopedResourceAccessing

  public init(
    customCAStore: OutpostDriveCustomCAStore,
    preferencesStore: DrivePreferencesStore,
    securityAccessor: SecurityScopedResourceAccessing = SystemSecurityScopedResourceAccessor()
  ) {
    self.customCAStore = customCAStore
    self.preferencesStore = preferencesStore
    self.securityAccessor = securityAccessor
  }

  @discardableResult
  public func importPEMFile(at fileURL: URL) throws -> CustomCAImportResult {
    let startedScope = securityAccessor.startAccessing(fileURL)
    defer {
      if startedScope {
        securityAccessor.stopAccessing(fileURL)
      }
    }
    let doc = try customCAStore.importPEMFile(at: fileURL)
    let bookmarkBase64 = securityAccessor.createBookmarkData(for: fileURL)?.base64EncodedString()
    _ = try preferencesStore.setCustomCABookmarkBase64(bookmarkBase64)
    return CustomCAImportResult(document: doc, bookmarkStored: bookmarkBase64 != nil)
  }

  public func clear() throws {
    try customCAStore.clear()
    _ = try preferencesStore.setCustomCABookmarkBase64(nil)
  }
}

// MARK: - Dynamic Custom CA URLSession Factory

/// Delegates every session creation to the latest `OutpostDriveCustomCAStore` trust anchors
/// so importing or clearing a custom CA PEM in Preferences takes effect immediately across
/// `OutpostAuthStoreCore` refreshes without restarting the app.
public final class DynamicCustomCASessionFactory: OutpostURLSessionFactoring, Sendable {
  private let customCAStore: OutpostDriveCustomCAStore
  private let protocolClasses: [AnyClass]?

  public init(
    customCAStore: OutpostDriveCustomCAStore,
    protocolClasses: [AnyClass]? = nil
  ) {
    self.customCAStore = customCAStore
    self.protocolClasses = protocolClasses
  }

  public var trustConfiguration: OutpostTLSTrustConfiguration {
    (try? customCAStore.loadTrustConfiguration()) ?? .systemDefault
  }

  public func makeConfiguration(options: OutpostURLSessionOptions) -> URLSessionConfiguration {
    resolveFactory().makeConfiguration(options: options)
  }

  public func makeTrustDelegate() -> OutpostTLSTrustSessionDelegate {
    resolveFactory().makeTrustDelegate()
  }

  public func makeSession(
    options: OutpostURLSessionOptions,
    delegate: URLSessionDelegate?,
    delegateQueue: OperationQueue?
  ) -> URLSession {
    resolveFactory().makeSession(options: options, delegate: delegate, delegateQueue: delegateQueue)
  }

  private func resolveFactory() -> OutpostURLSessionFactory {
    if let loaded = try? customCAStore.makeSessionFactory(protocolClasses: protocolClasses) {
      return loaded
    }
    return OutpostURLSessionFactory(
      trustConfiguration: .systemDefault,
      protocolClasses: protocolClasses
    )
  }
}
