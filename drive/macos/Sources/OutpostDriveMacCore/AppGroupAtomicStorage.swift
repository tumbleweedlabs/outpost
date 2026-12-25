import Darwin
import Foundation
import OutpostAuthStoreCore

/// Canonical frozen file layout inside the macOS App Group container.
/// All durable state lives in backup-excluded JSON files with per-store POSIX `flock`
/// locks and zero shared cross-process SQLite WAL files.
public struct OutpostDriveAppGroupLayout: Equatable, Sendable {
  public let containerURL: URL
  public let rootDirectoryURL: URL
  public let locksDirectoryURL: URL

  public init(containerURL: URL, subdirectory: String = "outpost-drive") {
    self.containerURL = containerURL
    self.rootDirectoryURL = subdirectory.isEmpty
      ? containerURL
      : containerURL.appendingPathComponent(subdirectory, isDirectory: true)
    self.locksDirectoryURL = self.rootDirectoryURL.appendingPathComponent("locks", isDirectory: true)
  }

  public static func resolve(
    appGroupID: String,
    fileManager: FileManager = .default
  ) -> OutpostDriveAppGroupLayout? {
    guard let validGroup = OutpostAppGroupProbe.resolveAppGroupIdentifier(appGroupID),
          let container = fileManager.containerURL(forSecurityApplicationGroupIdentifier: validGroup) else {
      return nil
    }
    return OutpostDriveAppGroupLayout(containerURL: container)
  }

  public var availableOfflineMarksURL: URL {
    rootDirectoryURL.appendingPathComponent("available-offline-marks.json", isDirectory: false)
  }

  public var trashHoldsURL: URL {
    rootDirectoryURL.appendingPathComponent("trash-holds.json", isDirectory: false)
  }

  public var conflictResolutionIntentsURL: URL {
    rootDirectoryURL.appendingPathComponent("conflict-resolutions.json", isDirectory: false)
  }

  public var shareLinkHandoffsURL: URL {
    rootDirectoryURL.appendingPathComponent("share-link-handoffs.json", isDirectory: false)
  }

  public var controlStateURL: URL {
    rootDirectoryURL.appendingPathComponent("control-state.json", isDirectory: false)
  }

  public var statusSnapshotURL: URL {
    rootDirectoryURL.appendingPathComponent("status-snapshot.json", isDirectory: false)
  }

  public var diagnosticsSnapshotURL: URL {
    rootDirectoryURL.appendingPathComponent("diagnostics-snapshot.json", isDirectory: false)
  }

  public var openUIRequestURL: URL {
    rootDirectoryURL.appendingPathComponent("open-ui-request.json", isDirectory: false)
  }

  public var customCACertificateURL: URL {
    rootDirectoryURL.appendingPathComponent("custom-ca.json", isDirectory: false)
  }

  public var preferencesURL: URL {
    rootDirectoryURL.appendingPathComponent("preferences.json", isDirectory: false)
  }

  public var updateCheckStateURL: URL {
    rootDirectoryURL.appendingPathComponent("update-check-state.json", isDirectory: false)
  }

  public var preservedDirtyDirectoryURL: URL {
    rootDirectoryURL.appendingPathComponent("preserved-dirty", isDirectory: true)
  }

  public var conflictPreviewsDirectoryURL: URL {
    rootDirectoryURL.appendingPathComponent("conflict-previews", isDirectory: true)
  }

  public var syncAnchorSnapshotsURL: URL {
    rootDirectoryURL.appendingPathComponent("sync-anchor-snapshots.json", isDirectory: false)
  }

  public var signOutDirtyHoldURL: URL {
    rootDirectoryURL.appendingPathComponent("sign-out-dirty-hold.json", isDirectory: false)
  }

  public var unconfirmedRevocationURL: URL {
    rootDirectoryURL.appendingPathComponent("unconfirmed-revocation.json", isDirectory: false)
  }

  public var accountTeardownLockURL: URL {
    lockURL(named: "account-teardown")
  }

  public var authStoreDirectoryURL: URL {
    containerURL.appendingPathComponent("outpost-auth-store", isDirectory: true)
  }

  public var fileProviderStateDirectoryURL: URL {
    containerURL.appendingPathComponent("outpost-file-provider", isDirectory: true)
  }

  public var fileProviderConflictsDirectoryURL: URL {
    containerURL.appendingPathComponent("outpost-files-provider-conflicts", isDirectory: true)
  }

  public func lockURL(named name: String) -> URL {
    locksDirectoryURL.appendingPathComponent("\(name).lock", isDirectory: false)
  }
}

/// Read result distinguishing a missing file from a valid decoded document or corruption/version mismatch.
public enum AppGroupStoreReadStatus<Value: Equatable & Sendable>: Equatable, Sendable {
  case missing
  case present(Value)
  case corrupted(String)
}

public enum AppGroupStorageError: Error, Equatable, Sendable, LocalizedError {
  case createTempFileFailed(String)
  case atomicRenameFailed(path: String, errno: Int32)
  case unsupportedSchemaVersion(expected: Int, actual: Int)
  case invalidDocument(String)

  public var errorDescription: String? {
    switch self {
    case .createTempFileFailed(let path):
      return "Failed to create temporary App Group file at \(path)"
    case .atomicRenameFailed(let path, let code):
      return "Atomic rename to \(path) failed with errno \(code)"
    case .unsupportedSchemaVersion(let expected, let actual):
      return "Unsupported App Group schema_version \(actual) (expected \(expected))"
    case .invalidDocument(let message):
      return message
    }
  }
}

public protocol VersionedAppGroupDocument: Codable, Equatable, Sendable {
  static var supportedSchemaVersion: Int { get }
  var schemaVersion: Int { get }
}

/// Cross-process locked, atomic, backup-excluded JSON file store using:
/// `AppGroupFileLock` (`flock`) + `0600` temp file + `F_FULLFSYNC` + POSIX `rename` + parent dir `F_FULLFSYNC`.
public final class AtomicAppGroupJSONStore<Document: VersionedAppGroupDocument>: @unchecked Sendable {
  public let fileURL: URL
  public let lock: AppGroupFileLock
  private let encoder: JSONEncoder
  private let decoder: JSONDecoder

  public init(fileURL: URL, lockFileURL: URL) {
    self.fileURL = fileURL
    self.lock = AppGroupFileLock(lockFileURL: lockFileURL)
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    self.encoder = encoder
    self.decoder = JSONDecoder()
  }

  public func readStatus() -> AppGroupStoreReadStatus<Document> {
    do {
      return try lock.withLock {
        readStatusUnlocked()
      }
    } catch {
      return .corrupted("Failed to acquire lock for \(fileURL.path): \(error.localizedDescription)")
    }
  }

  public func read() -> Document? {
    if case .present(let document) = readStatus() {
      return document
    }
    return nil
  }

  /// Returns the decoded document, `nil` when absent, or throws `AppGroupStorageError.invalidDocument`
  /// when corrupted or carrying an unsupported schema version (for fail-closed / eviction-safe callers).
  public func readChecked() throws -> Document? {
    switch readStatus() {
    case .missing:
      return nil
    case .present(let document):
      return document
    case .corrupted(let reason):
      throw AppGroupStorageError.invalidDocument(reason)
    }
  }

  /// Moves a corrupted store file aside atomically (`<name>.corrupt-<token>.json`)
  /// so diagnostics preserve the evidence while subsequent writes can recover cleanly.
  @discardableResult
  public func quarantineCorruptedFile(token: String = UUID().uuidString.lowercased()) throws -> URL? {
    try lock.withLock {
      let fileManager = FileManager.default
      guard fileManager.fileExists(atPath: fileURL.path) else { return nil }
      guard case .corrupted = readStatusUnlocked() else { return nil }
      let safeToken = token.replacingOccurrences(of: "/", with: "-")
      let stem = fileURL.deletingPathExtension().lastPathComponent
      let quarantinedURL = fileURL
        .deletingLastPathComponent()
        .appendingPathComponent("\(stem).corrupt-\(safeToken).json", isDirectory: false)
      let rc = Darwin.rename(fileURL.path, quarantinedURL.path)
      guard rc == 0 else {
        throw AppGroupStorageError.atomicRenameFailed(path: quarantinedURL.path, errno: errno)
      }
      Self.fullSyncDirectory(at: fileURL.deletingLastPathComponent())
      Self.excludeFromBackup(quarantinedURL)
      return quarantinedURL
    }
  }

  public func write(_ document: Document) throws {
    guard document.schemaVersion == Document.supportedSchemaVersion else {
      throw AppGroupStorageError.unsupportedSchemaVersion(
        expected: Document.supportedSchemaVersion,
        actual: document.schemaVersion
      )
    }
    try lock.withLock {
      try writeUnlocked(document)
    }
  }

  @discardableResult
  public func update<Result>(_ body: (Document?) throws -> (Document, Result)) throws -> Result {
    try updateIfNeeded { existing in
      let (nextDocument, result) = try body(existing)
      return (nextDocument, result)
    }
  }

  /// Locked read-modify-write that skips writing to disk when `body` returns `nil`
  /// for the next document (useful for no-op consume/mark operations on missing files).
  @discardableResult
  public func updateIfNeeded<Result>(_ body: (Document?) throws -> (Document?, Result)) throws -> Result {
    try lock.withLock {
      let existing: Document?
      switch readStatusUnlocked() {
      case .missing:
        existing = nil
      case .present(let doc):
        existing = doc
      case .corrupted(let reason):
        throw AppGroupStorageError.invalidDocument(reason)
      }
      let (nextDocument, result) = try body(existing)
      if let nextDocument {
        guard nextDocument.schemaVersion == Document.supportedSchemaVersion else {
          throw AppGroupStorageError.unsupportedSchemaVersion(
            expected: Document.supportedSchemaVersion,
            actual: nextDocument.schemaVersion
          )
        }
        try writeUnlocked(nextDocument)
      }
      return result
    }
  }

  public func clear() throws {
    try lock.withLock {
      let fileManager = FileManager.default
      guard fileManager.fileExists(atPath: fileURL.path) else { return }
      do {
        try fileManager.removeItem(at: fileURL)
      } catch let error as NSError
        where error.domain == NSCocoaErrorDomain && error.code == NSFileNoSuchFileError
      {
        return
      }
      Self.fullSyncDirectory(at: fileURL.deletingLastPathComponent())
    }
  }

  private func readStatusUnlocked() -> AppGroupStoreReadStatus<Document> {
    let fileManager = FileManager.default
    guard fileManager.fileExists(atPath: fileURL.path) else {
      return .missing
    }
    do {
      let data = try Data(contentsOf: fileURL)
      let document = try decoder.decode(Document.self, from: data)
      guard document.schemaVersion == Document.supportedSchemaVersion else {
        return .corrupted(
          "Unsupported schema_version \(document.schemaVersion) at \(fileURL.path) (expected \(Document.supportedSchemaVersion))"
        )
      }
      return .present(document)
    } catch {
      return .corrupted("Failed to decode \(fileURL.path): \(error.localizedDescription)")
    }
  }

  private func writeUnlocked(_ document: Document) throws {
    let fileManager = FileManager.default
    let parentDir = fileURL.deletingLastPathComponent()
    try fileManager.createDirectory(at: parentDir, withIntermediateDirectories: true)
    Self.excludeFromBackup(parentDir)

    let data = try encoder.encode(document)
    let tmpURL = parentDir.appendingPathComponent(
      ".\(fileURL.lastPathComponent).\(UUID().uuidString.lowercased()).tmp",
      isDirectory: false
    )
    var committed = false
    defer {
      if !committed {
        try? fileManager.removeItem(at: tmpURL)
      }
    }

    guard fileManager.createFile(
      atPath: tmpURL.path,
      contents: nil,
      attributes: [.posixPermissions: 0o600]
    ) else {
      throw AppGroupStorageError.createTempFileFailed(tmpURL.path)
    }

    let handle = try FileHandle(forWritingTo: tmpURL)
    do {
      try handle.write(contentsOf: data)
      Self.fullSyncFileDescriptor(handle.fileDescriptor)
      try handle.close()
    } catch {
      try? handle.close()
      throw error
    }
    Self.excludeFromBackup(tmpURL)

    let rc = Darwin.rename(tmpURL.path, fileURL.path)
    guard rc == 0 else {
      throw AppGroupStorageError.atomicRenameFailed(path: fileURL.path, errno: errno)
    }
    Self.fullSyncDirectory(at: parentDir)
    Self.excludeFromBackup(fileURL)
    committed = true
  }

  private static func excludeFromBackup(_ url: URL) {
    var mutableURL = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutableURL.setResourceValues(values)
  }

  private static func fullSyncFileDescriptor(_ fd: Int32) {
    if fcntl(fd, F_FULLFSYNC) != 0 {
      _ = Darwin.fsync(fd)
    }
  }

  private static func fullSyncDirectory(at directoryURL: URL) {
    let dirFd = directoryURL.withUnsafeFileSystemRepresentation { pathPtr -> Int32 in
      guard let pathPtr else { return -1 }
      return Darwin.open(pathPtr, O_RDONLY)
    }
    guard dirFd >= 0 else { return }
    defer { _ = Darwin.close(dirFd) }
    fullSyncFileDescriptor(dirFd)
  }
}

public enum OutpostISO8601 {
  public static func format(_ date: Date = Date()) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.string(from: date)
  }

  public static func parse(_ raw: String) -> Date? {
    let withFractional = ISO8601DateFormatter()
    withFractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let parsed = withFractional.date(from: raw) {
      return parsed
    }
    let basic = ISO8601DateFormatter()
    basic.formatOptions = [.withInternetDateTime]
    return basic.date(from: raw)
  }
}

/// Deadlock-free async cross-process file lock shared by account teardown, revocation,
/// and sign-out coordinators (`account-teardown.lock`).
///
/// Combines an in-process FIFO async gate (per lock file path) with a dedicated concurrent
/// `flock` wait queue so concurrent calls on the SAME instance, DIFFERENT instances, or
/// DIFFERENT processes serialize cleanly without blocking Swift's cooperative thread pool
/// or deadlocking against inner `OutpostAuthStoreCore.lock` work.
public final class CrossProcessAsyncFileLock: @unchecked Sendable {
  public let lockFileURL: URL
  private static let gateRegistryLock = NSLock()
  nonisolated(unsafe) private static var gatesByPath: [String: AsyncFIFOGate] = [:]
  private static let flockQueue = DispatchQueue(
    label: "com.tumbleweedlabs.outpost.drive.cross-process-flock",
    attributes: .concurrent
  )

  public init(lockFileURL: URL) {
    self.lockFileURL = lockFileURL
  }

  public func withLock<T: Sendable>(
    _ body: @escaping @Sendable () async throws -> T
  ) async throws -> T {
    let gate = Self.gate(for: lockFileURL.standardizedFileURL.path)
    await gate.acquire()
    var releasedGate = false
    defer {
      if !releasedGate {
        gate.release()
      }
    }

    let url = lockFileURL
    let fd: Int32 = try await withCheckedThrowingContinuation { continuation in
      Self.flockQueue.async {
        do {
          let fm = FileManager.default
          let parentDir = url.deletingLastPathComponent()
          try fm.createDirectory(at: parentDir, withIntermediateDirectories: true)
          var mutableParent = parentDir
          var values = URLResourceValues()
          values.isExcludedFromBackup = true
          try? mutableParent.setResourceValues(values)

          let opened = url.withUnsafeFileSystemRepresentation { ptr -> Int32 in
            guard let ptr else { return -1 }
            return Darwin.open(ptr, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
          }
          guard opened >= 0 else {
            throw AppGroupStorageError.invalidDocument(
              "open(\(url.path)) failed with errno \(errno)"
            )
          }
          var mutableURL = url
          try? mutableURL.setResourceValues(values)

          while true {
            if flock(opened, LOCK_EX) == 0 {
              break
            }
            if errno == EINTR { continue }
            let code = errno
            _ = Darwin.close(opened)
            throw AppGroupStorageError.invalidDocument(
              "flock(LOCK_EX) on \(url.path) failed with errno \(code)"
            )
          }
          continuation.resume(returning: opened)
        } catch {
          continuation.resume(throwing: error)
        }
      }
    }

    defer {
      _ = flock(fd, LOCK_UN)
      _ = Darwin.close(fd)
      releasedGate = true
      gate.release()
    }

    return try await body()
  }

  private static func gate(for path: String) -> AsyncFIFOGate {
    gateRegistryLock.lock()
    defer { gateRegistryLock.unlock() }
    if let existing = gatesByPath[path] {
      return existing
    }
    let created = AsyncFIFOGate()
    gatesByPath[path] = created
    return created
  }
}

private final class AsyncFIFOGate: @unchecked Sendable {
  private let lock = NSLock()
  private var locked = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  func acquire() async {
    let acquiredImmediately = lock.withLock { () -> Bool in
      if !locked {
        locked = true
        return true
      }
      return false
    }
    if acquiredImmediately {
      return
    }
    await withCheckedContinuation { continuation in
      let resumeNow = lock.withLock { () -> Bool in
        if !locked {
          locked = true
          return true
        }
        waiters.append(continuation)
        return false
      }
      if resumeNow {
        continuation.resume()
      }
    }
  }

  func release() {
    let next = lock.withLock { () -> CheckedContinuation<Void, Never>? in
      if waiters.isEmpty {
        locked = false
        return nil
      }
      return waiters.removeFirst()
    }
    next?.resume()
  }
}
