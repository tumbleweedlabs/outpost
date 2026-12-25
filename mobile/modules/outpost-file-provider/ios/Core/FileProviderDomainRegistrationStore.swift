import Foundation

/// Tracks whether this app installation may have any registered iOS
/// `NSFileProviderDomain`s so sign-out and wipe teardown can skip waking
/// `fileproviderd` over XPC when the user has never enabled iOS Files
/// integration, while remaining fail-closed on crashes and upgrades.
///
/// Stored under the app-private Application Support directory (never the App
/// Group container) so its lifetime matches iOS's own `NSFileProviderDomain`
/// teardown on app uninstall and is unaffected by `FileProviderStateStore.clearAll()`.
public final class FileProviderDomainRegistrationStore: @unchecked Sendable {
  public static let directoryName = "outpost-file-provider"
  public static let registeredMarkerFilename = "domain-registered"
  public static let cleanMarkerFilename = "tracking-clean"

  public let directoryURL: URL
  private let fileManager: FileManager
  private let lock = NSLock()

  public init(directoryURL: URL, fileManager: FileManager = .default) {
    self.directoryURL = directoryURL
    self.fileManager = fileManager
  }

  public static func standard(fileManager: FileManager = .default) -> FileProviderDomainRegistrationStore {
    let appSupport =
      fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? fileManager.temporaryDirectory
    return FileProviderDomainRegistrationStore(
      directoryURL: appSupport.appendingPathComponent(directoryName, isDirectory: true),
      fileManager: fileManager
    )
  }

  private var registeredMarkerURL: URL {
    directoryURL.appendingPathComponent(Self.registeredMarkerFilename, isDirectory: false)
  }

  private var cleanMarkerURL: URL {
    directoryURL.appendingPathComponent(Self.cleanMarkerFilename, isDirectory: false)
  }

  /// Records a clean baseline on a brand-new installation where iOS guarantees
  /// zero `NSFileProviderDomain`s exist. On upgrades from older builds
  /// (`isFreshInstall == false`), leaves tracking uninitialized so the first
  /// teardown queries `fileproviderd` conservatively.
  public func initializeOnLaunch(isFreshInstall: Bool) throws {
    try lock.withLock {
      guard isFreshInstall else { return }
      if fileManager.fileExists(atPath: registeredMarkerURL.path) {
        return
      }
      if fileManager.fileExists(atPath: cleanMarkerURL.path) {
        return
      }
      try writeMarker(at: cleanMarkerURL)
    }
  }

  /// Returns `false` only when we have affirmative proof that zero domains are
  /// registered (`tracking-clean` exists and `domain-registered` does not).
  /// Fail-closed (`true`) on upgrades, crashes mid-registration, or missing state.
  public var mayHaveRegisteredDomains: Bool {
    lock.withLock {
      if fileManager.fileExists(atPath: registeredMarkerURL.path) {
        return true
      }
      return !fileManager.fileExists(atPath: cleanMarkerURL.path)
    }
  }

  /// Call immediately *before* `NSFileProviderManager.add(_:)` so even a crash
  /// mid-registration forces future wipes to query and remove the domain.
  public func markRegistered() throws {
    try lock.withLock {
      try writeMarker(at: registeredMarkerURL)
      try removeIfExists(cleanMarkerURL)
    }
  }

  /// Call only *after* `NSFileProviderManager` confirms all domains are removed
  /// with zero errors.
  public func markCleared() throws {
    try lock.withLock {
      try writeMarker(at: cleanMarkerURL)
      try removeIfExists(registeredMarkerURL)
    }
  }

  private func writeMarker(at url: URL) throws {
    try fileManager.createDirectory(at: directoryURL, withIntermediateDirectories: true)
    excludeFromBackup(directoryURL)
    try Data("1\n".utf8).write(to: url, options: .atomic)
    excludeFromBackup(url)
  }

  private func removeIfExists(_ url: URL) throws {
    if fileManager.fileExists(atPath: url.path) {
      try fileManager.removeItem(at: url)
    }
  }

  private func excludeFromBackup(_ url: URL) {
    var mutableURL = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutableURL.setResourceValues(values)
  }
}
