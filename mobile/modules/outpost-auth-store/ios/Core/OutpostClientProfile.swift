import Darwin
import Foundation

/// Explicit client profile separating iOS mobile (`outpost-mobile`) from macOS Outpost
/// Drive (`outpost-drive`) across shared Swift auth, Keychain, and File Provider modules
/// (`ADR-0039` / `#1348`).
public enum OutpostClientProfile: String, Codable, Equatable, Sendable {
  case mobile
  case drive

  /// Current whole-number Outpost Drive protocol revision advertised in `X-Outpost-Drive-Protocol`.
  public static let driveProtocolRevision: Int = RefreshOptions.defaultProtocolRevision

  public var clientId: String {
    switch self {
    case .mobile: return "outpost-mobile"
    case .drive: return "outpost-drive"
    }
  }

  public var protocolHeaderName: String {
    switch self {
    case .mobile: return "X-Outpost-Mobile-Protocol"
    case .drive: return "X-Outpost-Drive-Protocol"
    }
  }

  /// Optional OAuth token form field sent alongside `protocolHeaderName`.
  /// In `.drive` mode, the server accepts `X-Outpost-Drive-Protocol` and/or
  /// `drive_protocol_revision`.
  public var protocolFormFieldName: String? {
    switch self {
    case .mobile: return nil
    case .drive: return "drive_protocol_revision"
    }
  }

  public var defaultDevicePlatform: String {
    switch self {
    case .mobile: return "ios"
    case .drive: return "macos"
    }
  }

  public var minProtocolRevisionJSONKey: String {
    switch self {
    case .mobile: return "min_mobile_protocol_revision"
    case .drive: return "min_drive_protocol_revision"
    }
  }

  public var defaultFallbackDeviceName: String {
    switch self {
    case .mobile: return "iOS Device"
    case .drive: return "Mac"
    }
  }

  public var usesDataProtectionKeychain: Bool {
    switch self {
    case .mobile: return false
    case .drive: return true
    }
  }
}

/// Result of probing real App Group directory read/write access on startup.
public struct AppGroupAccessProbeResult: Equatable, Sendable {
  public let ok: Bool
  public let directoryURL: URL?
  public let code: String?
  public let message: String

  public init(
    ok: Bool,
    directoryURL: URL?,
    code: String? = nil,
    message: String
  ) {
    self.ok = ok
    self.directoryURL = directoryURL
    self.code = code
    self.message = message
  }
}

/// Verifies real App Group directory read/write access at startup (on macOS,
/// `containerURL(forSecurityApplicationGroupIdentifier:)` can return a path even when
/// sandbox/entitlement write access is unavailable).
public enum OutpostAppGroupProbe {
  public static func resolveAppGroupIdentifier(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
          !trimmed.isEmpty,
          !trimmed.contains("$(") else {
      return nil
    }
    return trimmed
  }

  /// Resolves the App Group identifier from an Info.plist dictionary:
  /// checks top-level `OutpostAppGroup` first, and in `.drive` mode falls back to
  /// nested `NSExtension.NSExtensionFileProviderDocumentGroup` (matching macOS File Provider
  /// extension Info.plist layout).
  public static func resolveAppGroupIdentifier(
    in infoDictionary: [String: Any]?,
    profile: OutpostClientProfile = .drive
  ) -> String? {
    if let topLevel = resolveAppGroupIdentifier(infoDictionary?["OutpostAppGroup"] as? String) {
      return topLevel
    }
    if profile == .drive,
       let nsExtension = infoDictionary?["NSExtension"] as? [String: Any],
       let docGroup = resolveAppGroupIdentifier(
         nsExtension["NSExtensionFileProviderDocumentGroup"] as? String
       ) {
      return docGroup
    }
    return nil
  }

  public static func resolveAppGroupIdentifier(
    in bundle: Bundle,
    profile: OutpostClientProfile = .drive
  ) -> String? {
    resolveAppGroupIdentifier(in: bundle.infoDictionary, profile: profile)
  }

  public static func probe(
    appGroupIdentifier rawIdentifier: String?,
    subdirectory: String = "outpost-auth-store",
    fileManager: FileManager = .default
  ) -> AppGroupAccessProbeResult {
    guard let appGroupIdentifier = resolveAppGroupIdentifier(rawIdentifier) else {
      return AppGroupAccessProbeResult(
        ok: false,
        directoryURL: nil,
        code: "app_group_not_configured",
        message: "OutpostAppGroup is missing or unexpanded in Info.plist; macOS Outpost Drive requires a Team-ID-prefixed App Group container."
      )
    }
    guard let containerURL = fileManager.containerURL(
      forSecurityApplicationGroupIdentifier: appGroupIdentifier
    ) else {
      return AppGroupAccessProbeResult(
        ok: false,
        directoryURL: nil,
        code: "app_group_container_unavailable",
        message: "macOS returned no App Group container URL for \(appGroupIdentifier). Verify com.apple.security.application-groups entitlement and signing."
      )
    }
    let targetDir = subdirectory.isEmpty
      ? containerURL
      : containerURL.appendingPathComponent(subdirectory, isDirectory: true)
    return probe(directoryURL: targetDir, fileManager: fileManager)
  }

  public static func probe(
    directoryURL: URL,
    fileManager: FileManager = .default
  ) -> AppGroupAccessProbeResult {
    let probeURL = directoryURL.appendingPathComponent(
      ".outpost-app-group-probe-\(UUID().uuidString.lowercased()).tmp",
      isDirectory: false
    )
    let nonce = Data("outpost-probe-\(UUID().uuidString.lowercased())".utf8)
    do {
      try fileManager.createDirectory(at: directoryURL, withIntermediateDirectories: true)
      excludeURLFromBackup(directoryURL)
      defer {
        try? fileManager.removeItem(at: probeURL)
      }
      try nonce.write(to: probeURL, options: [.atomic])
      let readBack = try Data(contentsOf: probeURL)
      guard readBack == nonce else {
        return AppGroupAccessProbeResult(
          ok: false,
          directoryURL: directoryURL,
          code: "app_group_io_failed",
          message: "App Group read-back verification failed at \(directoryURL.path)."
        )
      }
      try fileManager.removeItem(at: probeURL)
      return AppGroupAccessProbeResult(
        ok: true,
        directoryURL: directoryURL,
        code: nil,
        message: "Verified App Group read/write access at \(directoryURL.path)."
      )
    } catch {
      return AppGroupAccessProbeResult(
        ok: false,
        directoryURL: directoryURL,
        code: "app_group_io_failed",
        message: "App Group directory read/write probe failed at \(directoryURL.path): \(error.localizedDescription)"
      )
    }
  }
}

/// Revocation disposition returned by Outpost on `400 invalid_grant` for `outpost-drive`
/// (`ADR-0039` / `#1348`).
public enum DriveRevocationAction: String, Codable, Equatable, Sendable {
  case lock
  case wipe

  /// Parses the server's `revocation_action` field, defaulting safely to `.lock` when
  /// absent, empty, or unknown so unsent desktop work is never silently wiped.
  public static func parse(_ raw: String?) -> DriveRevocationAction {
    switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "wipe":
      return .wipe
    case "lock":
      return .lock
    default:
      return .lock
    }
  }
}

/// Durable App Group marker written BEFORE clearing Keychain credentials on `400 invalid_grant`
/// in `.drive` mode so the companion app, extension, or CLI always finishes the exact
/// `lock`-vs-`wipe` teardown even across crashes or while the companion app is closed.
public struct PendingRevocationMarker: Codable, Equatable, Sendable {
  public static let currentSchemaVersion = 1

  public let schemaVersion: Int
  public let action: DriveRevocationAction
  public let instanceUrl: String
  public let familyId: String
  public let userId: String?
  public let errorCode: String
  public let message: String?
  public let recordedAt: String

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case action
    case instanceUrl = "instance_url"
    case familyId = "family_id"
    case userId = "user_id"
    case errorCode = "error_code"
    case message
    case recordedAt = "recorded_at"
  }

  public init(
    schemaVersion: Int = PendingRevocationMarker.currentSchemaVersion,
    action: DriveRevocationAction,
    instanceUrl: String,
    familyId: String,
    userId: String? = nil,
    errorCode: String = "invalid_grant",
    message: String? = nil,
    recordedAt: String
  ) {
    self.schemaVersion = schemaVersion
    self.action = action
    self.instanceUrl = instanceUrl
    self.familyId = familyId
    let trimmedUser = userId?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.userId = (trimmedUser?.isEmpty == false) ? trimmedUser : nil
    self.errorCode = errorCode
    let trimmedMsg = message?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.message = (trimmedMsg?.isEmpty == false) ? trimmedMsg : nil
    self.recordedAt = recordedAt
  }

  public func toDictionary() -> [String: Any] {
    var dict: [String: Any] = [
      "schemaVersion": schemaVersion,
      "action": action.rawValue,
      "instanceUrl": instanceUrl,
      "familyId": familyId,
      "errorCode": errorCode,
      "recordedAt": recordedAt,
    ]
    if let userId {
      dict["userId"] = userId
    }
    if let message {
      dict["message"] = message
    }
    return dict
  }
}

public enum PendingRevocationMarkerReadResult: Equatable, Sendable {
  case none
  case present(PendingRevocationMarker)
  case corrupted(String)
}

public protocol PendingRevocationMarkerStorage: Sendable {
  func read() -> PendingRevocationMarker?
  func readStatus() -> PendingRevocationMarkerReadResult
  func write(_ marker: PendingRevocationMarker) throws
  func clear() throws
}

public extension PendingRevocationMarkerStorage {
  func readStatus() -> PendingRevocationMarkerReadResult {
    if let marker = read() {
      return .present(marker)
    }
    return .none
  }
}

public final class NoOpPendingRevocationMarkerStorage: PendingRevocationMarkerStorage, @unchecked Sendable {
  public init() {}
  public func read() -> PendingRevocationMarker? { nil }
  public func readStatus() -> PendingRevocationMarkerReadResult { .none }
  public func write(_ marker: PendingRevocationMarker) throws {}
  public func clear() throws {}
}

/// Persists `PendingRevocationMarker` durably inside the backup-excluded App Group container
/// using write-to-temp + `F_FULLFSYNC` + atomic POSIX `rename` + parent-directory `F_FULLFSYNC`
/// so a crash or power loss before teardown never drops a `wipe` or `lock` instruction.
public final class FilePendingRevocationMarkerStorage: PendingRevocationMarkerStorage, @unchecked Sendable {
  public static let defaultFilename = "outpost-pending-revocation.json"

  public let fileURL: URL
  private let encoder: JSONEncoder
  private let decoder: JSONDecoder

  public init(fileURL: URL) {
    self.fileURL = fileURL
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    self.encoder = encoder
    self.decoder = JSONDecoder()
  }

  public convenience init(
    directoryURL: URL,
    filename: String = FilePendingRevocationMarkerStorage.defaultFilename
  ) {
    self.init(fileURL: directoryURL.appendingPathComponent(filename, isDirectory: false))
  }

  public func readStatus() -> PendingRevocationMarkerReadResult {
    let fileManager = FileManager.default
    guard fileManager.fileExists(atPath: fileURL.path) else {
      return .none
    }
    do {
      let data = try Data(contentsOf: fileURL)
      let marker = try decoder.decode(PendingRevocationMarker.self, from: data)
      return .present(marker)
    } catch {
      return .corrupted(
        "Pending revocation marker at \(fileURL.path) could not be read or decoded: \(error.localizedDescription)"
      )
    }
  }

  public func read() -> PendingRevocationMarker? {
    if case .present(let marker) = readStatus() {
      return marker
    }
    return nil
  }

  public func write(_ marker: PendingRevocationMarker) throws {
    let fileManager = FileManager.default
    let parentDir = fileURL.deletingLastPathComponent()
    try fileManager.createDirectory(at: parentDir, withIntermediateDirectories: true)
    excludeURLFromBackup(parentDir)

    let data = try encoder.encode(marker)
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

    guard fileManager.createFile(atPath: tmpURL.path, contents: nil, attributes: [
      .posixPermissions: 0o600,
    ]) else {
      throw AuthStoreError.markerWriteFailed("Could not create temporary pending revocation marker at \(tmpURL.path)")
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
    excludeURLFromBackup(tmpURL)

    let rc = Darwin.rename(tmpURL.path, fileURL.path)
    guard rc == 0 else {
      let code = errno
      throw AuthStoreError.markerWriteFailed("Atomic rename of pending revocation marker failed with errno \(code)")
    }
    Self.fullSyncDirectory(at: parentDir)
    excludeURLFromBackup(fileURL)
    committed = true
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

  public func clear() throws {
    let fileManager = FileManager.default
    guard fileManager.fileExists(atPath: fileURL.path) else {
      return
    }
    do {
      try fileManager.removeItem(at: fileURL)
    } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileNoSuchFileError {
      return
    }
  }
}
