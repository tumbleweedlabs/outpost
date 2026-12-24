import Foundation

/// Persisted macOS Outpost Drive user preferences stored atomically in the backup-excluded
/// App Group container so `Outpost Drive.app` and `outpost-drive` CLI share one source of truth.
public struct DrivePreferencesDocument: VersionedAppGroupDocument {
  public static let supportedSchemaVersion = 1

  public let schemaVersion: Int
  public let updatedAt: String
  /// Launch at Login (`SMAppService.mainApp`) preference — enabled by default (opt-out).
  public let launchAtLoginEnabled: Bool
  /// Opt-out daily GitHub Releases update check preference — enabled by default.
  public let updateCheckEnabled: Bool
  /// Whether prerelease `drive-vX.Y.Z-...` tags are eligible for update notices (default `false`).
  public let includePrereleases: Bool
  /// Whether local user notifications (e.g. Copy Share Link toast) are enabled (default `true`).
  public let notificationsEnabled: Bool
  /// Optional base64-encoded security-scoped bookmark for a user-picked custom CA PEM file.
  public let customCABookmarkBase64: String?
  /// Optional user-selected directory where the `outpost-drive` CLI symlink was installed.
  public let cliInstallDirectoryPath: String?

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case updatedAt = "updated_at"
    case launchAtLoginEnabled = "launch_at_login_enabled"
    case updateCheckEnabled = "update_check_enabled"
    case includePrereleases = "include_prereleases"
    case notificationsEnabled = "notifications_enabled"
    case customCABookmarkBase64 = "custom_ca_bookmark_base64"
    case cliInstallDirectoryPath = "cli_install_directory_path"
  }

  public init(
    schemaVersion: Int = DrivePreferencesDocument.supportedSchemaVersion,
    updatedAt: String = OutpostISO8601.format(),
    launchAtLoginEnabled: Bool = true,
    updateCheckEnabled: Bool = true,
    includePrereleases: Bool = false,
    notificationsEnabled: Bool = true,
    customCABookmarkBase64: String? = nil,
    cliInstallDirectoryPath: String? = nil
  ) {
    self.schemaVersion = schemaVersion
    self.updatedAt = updatedAt
    self.launchAtLoginEnabled = launchAtLoginEnabled
    self.updateCheckEnabled = updateCheckEnabled
    self.includePrereleases = includePrereleases
    self.notificationsEnabled = notificationsEnabled
    let trimmedBookmark = customCABookmarkBase64?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.customCABookmarkBase64 = (trimmedBookmark?.isEmpty == false) ? trimmedBookmark : nil
    let trimmedCLI = cliInstallDirectoryPath?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.cliInstallDirectoryPath = (trimmedCLI?.isEmpty == false) ? trimmedCLI : nil
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let schemaVersion = try container.decode(Int.self, forKey: .schemaVersion)
    let updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt) ?? OutpostISO8601.format()
    let launchAtLoginEnabled = try container.decodeIfPresent(Bool.self, forKey: .launchAtLoginEnabled) ?? true
    let updateCheckEnabled = try container.decodeIfPresent(Bool.self, forKey: .updateCheckEnabled) ?? true
    let includePrereleases = try container.decodeIfPresent(Bool.self, forKey: .includePrereleases) ?? false
    let notificationsEnabled = try container.decodeIfPresent(Bool.self, forKey: .notificationsEnabled) ?? true
    let customCABookmarkBase64 = try container.decodeIfPresent(String.self, forKey: .customCABookmarkBase64)
    let cliInstallDirectoryPath = try container.decodeIfPresent(String.self, forKey: .cliInstallDirectoryPath)
    self.init(
      schemaVersion: schemaVersion,
      updatedAt: updatedAt,
      launchAtLoginEnabled: launchAtLoginEnabled,
      updateCheckEnabled: updateCheckEnabled,
      includePrereleases: includePrereleases,
      notificationsEnabled: notificationsEnabled,
      customCABookmarkBase64: customCABookmarkBase64,
      cliInstallDirectoryPath: cliInstallDirectoryPath
    )
  }

  public static func defaults(now: String = OutpostISO8601.format()) -> DrivePreferencesDocument {
    DrivePreferencesDocument(updatedAt: now)
  }
}

/// Cross-process atomic store for user preferences (`preferences.json`).
public final class DrivePreferencesStore: Sendable {
  private let storage: AtomicAppGroupJSONStore<DrivePreferencesDocument>

  public init(layout: OutpostDriveAppGroupLayout) {
    self.storage = AtomicAppGroupJSONStore(
      fileURL: layout.preferencesURL,
      lockFileURL: layout.lockURL(named: "preferences")
    )
  }

  public func readStatus() -> AppGroupStoreReadStatus<DrivePreferencesDocument> {
    storage.readStatus()
  }

  public func load(defaultNow: String = OutpostISO8601.format()) -> DrivePreferencesDocument {
    storage.read() ?? .defaults(now: defaultNow)
  }

  /// Throws on corrupted/unreadable preferences so fail-closed callers (such as
  /// update checking) never silently treat a corrupt file as opted-in.
  public func loadChecked(defaultNow: String = OutpostISO8601.format()) throws -> DrivePreferencesDocument {
    try storage.readChecked() ?? .defaults(now: defaultNow)
  }

  @discardableResult
  public func update(
    now: String = OutpostISO8601.format(),
    _ transform: (DrivePreferencesDocument) -> DrivePreferencesDocument
  ) throws -> DrivePreferencesDocument {
    try storage.update { existing in
      let base = existing ?? .defaults(now: now)
      let transformed = transform(base)
      let normalized = DrivePreferencesDocument(
        schemaVersion: DrivePreferencesDocument.supportedSchemaVersion,
        updatedAt: now,
        launchAtLoginEnabled: transformed.launchAtLoginEnabled,
        updateCheckEnabled: transformed.updateCheckEnabled,
        includePrereleases: transformed.includePrereleases,
        notificationsEnabled: transformed.notificationsEnabled,
        customCABookmarkBase64: transformed.customCABookmarkBase64,
        cliInstallDirectoryPath: transformed.cliInstallDirectoryPath
      )
      return (normalized, normalized)
    }
  }

  @discardableResult
  public func setUpdateCheckEnabled(
    _ enabled: Bool,
    now: String = OutpostISO8601.format()
  ) throws -> DrivePreferencesDocument {
    try update(now: now) { current in
      DrivePreferencesDocument(
        updatedAt: now,
        launchAtLoginEnabled: current.launchAtLoginEnabled,
        updateCheckEnabled: enabled,
        includePrereleases: current.includePrereleases,
        notificationsEnabled: current.notificationsEnabled,
        customCABookmarkBase64: current.customCABookmarkBase64,
        cliInstallDirectoryPath: current.cliInstallDirectoryPath
      )
    }
  }

  @discardableResult
  public func setLaunchAtLoginEnabled(
    _ enabled: Bool,
    now: String = OutpostISO8601.format()
  ) throws -> DrivePreferencesDocument {
    try update(now: now) { current in
      DrivePreferencesDocument(
        updatedAt: now,
        launchAtLoginEnabled: enabled,
        updateCheckEnabled: current.updateCheckEnabled,
        includePrereleases: current.includePrereleases,
        notificationsEnabled: current.notificationsEnabled,
        customCABookmarkBase64: current.customCABookmarkBase64,
        cliInstallDirectoryPath: current.cliInstallDirectoryPath
      )
    }
  }

  @discardableResult
  public func setNotificationsEnabled(
    _ enabled: Bool,
    now: String = OutpostISO8601.format()
  ) throws -> DrivePreferencesDocument {
    try update(now: now) { current in
      DrivePreferencesDocument(
        updatedAt: now,
        launchAtLoginEnabled: current.launchAtLoginEnabled,
        updateCheckEnabled: current.updateCheckEnabled,
        includePrereleases: current.includePrereleases,
        notificationsEnabled: enabled,
        customCABookmarkBase64: current.customCABookmarkBase64,
        cliInstallDirectoryPath: current.cliInstallDirectoryPath
      )
    }
  }

  @discardableResult
  public func setIncludePrereleases(
    _ enabled: Bool,
    now: String = OutpostISO8601.format()
  ) throws -> DrivePreferencesDocument {
    try update(now: now) { current in
      DrivePreferencesDocument(
        updatedAt: now,
        launchAtLoginEnabled: current.launchAtLoginEnabled,
        updateCheckEnabled: current.updateCheckEnabled,
        includePrereleases: enabled,
        notificationsEnabled: current.notificationsEnabled,
        customCABookmarkBase64: current.customCABookmarkBase64,
        cliInstallDirectoryPath: current.cliInstallDirectoryPath
      )
    }
  }

  @discardableResult
  public func setCustomCABookmarkBase64(
    _ bookmarkBase64: String?,
    now: String = OutpostISO8601.format()
  ) throws -> DrivePreferencesDocument {
    try update(now: now) { current in
      DrivePreferencesDocument(
        updatedAt: now,
        launchAtLoginEnabled: current.launchAtLoginEnabled,
        updateCheckEnabled: current.updateCheckEnabled,
        includePrereleases: current.includePrereleases,
        notificationsEnabled: current.notificationsEnabled,
        customCABookmarkBase64: bookmarkBase64,
        cliInstallDirectoryPath: current.cliInstallDirectoryPath
      )
    }
  }

  @discardableResult
  public func setCLIInstallDirectoryPath(
    _ directoryPath: String?,
    now: String = OutpostISO8601.format()
  ) throws -> DrivePreferencesDocument {
    try update(now: now) { current in
      DrivePreferencesDocument(
        updatedAt: now,
        launchAtLoginEnabled: current.launchAtLoginEnabled,
        updateCheckEnabled: current.updateCheckEnabled,
        includePrereleases: current.includePrereleases,
        notificationsEnabled: current.notificationsEnabled,
        customCABookmarkBase64: current.customCABookmarkBase64,
        cliInstallDirectoryPath: directoryPath
      )
    }
  }

  @discardableResult
  public func quarantineCorruptedFile(token: String = UUID().uuidString.lowercased()) throws -> URL? {
    try storage.quarantineCorruptedFile(token: token)
  }

  public func clear() throws {
    try storage.clear()
  }
}
