import Foundation
import OutpostDriveMacCore

/// Canonical Outpost Drive UI vocabulary (ADR-0039 / Wave 1 parity).
public enum OutpostDriveVocabulary {
  public static let appName = "Outpost Drive"
  public static let availableOffline = "Available Offline"
  public static let freeUpSpace = "Free Up Space"
  public static let pendingChanges = "Pending Changes"
  public static let syncConflict = "Sync Conflict"
  public static let shareLink = "Share Link"
  public static let trash = "Trash"
}

public enum ShareLinkExpiryPreset: String, CaseIterable, Equatable, Sendable, Identifiable {
  case never
  case hours24 = "24h"
  case days7 = "7d"
  case days30 = "30d"

  public var id: String { rawValue }

  public var displayLabel: String {
    switch self {
    case .never: return "Never expires"
    case .hours24: return "Expires in 24 hours"
    case .days7: return "Expires in 7 days"
    case .days30: return "Expires in 30 days"
    }
  }
}

/// Pure, deterministic presentation formatters matching Wave 1 (`drive/tray/ui/format.js`).
public enum OutpostDriveFormatting {
  private static let byteUnits = ["B", "KiB", "MiB", "GiB", "TiB"]

  private static let sourceLabels: [String: String] = [
    "drive": "Outpost Drive",
    "mobile": "Mobile",
    "desktop": "Desktop",
    "web": "Web",
    "mcp": "MCP",
    "server": "Outpost server",
    "external": "External edit",
  ]

  public static func formatBytes(_ bytes: Int64) -> String {
    guard bytes > 0 else { return "0 B" }
    var value = Double(bytes)
    var idx = 0
    while value >= 1024.0 && idx < byteUnits.count - 1 {
      value /= 1024.0
      idx += 1
    }
    if idx == 0 {
      return "\(bytes) B"
    }
    return String(format: "%.1f %@", value, byteUnits[idx])
  }

  public static func formatDeviceAttribution(deviceName: String?, source: String?) -> String {
    let cleanName = deviceName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let cleanSource = source?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    let sourceLabel = sourceLabels[cleanSource] ?? cleanSource

    if !cleanName.isEmpty && !sourceLabel.isEmpty {
      return "\(cleanName) (\(sourceLabel))"
    }
    if !cleanName.isEmpty {
      return cleanName
    }
    if !sourceLabel.isEmpty {
      return sourceLabel
    }
    return "Unknown device"
  }

  public static func connectionStateLabel(_ state: DriveConnectionState) -> String {
    switch state {
    case .synced:
      return "Up to date"
    case .syncing:
      return "Syncing"
    case .connecting:
      return "Connecting"
    case .offline:
      return "Offline"
    case .paused:
      return "Paused"
    case .conflict:
      return OutpostDriveVocabulary.syncConflict
    case .locked:
      return "Locked"
    case .appTooOld:
      return "Update required"
    case .signedOut:
      return "Signed out"
    case .error:
      return "Sync Error"
    }
  }

  public static func formatTimestamp(
    _ raw: String?,
    locale: Locale = .current,
    timeZone: TimeZone = .current
  ) -> String {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return "Unknown time"
    }
    let date: Date
    if let parsed = OutpostISO8601.parse(trimmed) {
      date = parsed
    } else if let unixSeconds = TimeInterval(trimmed) {
      date = Date(timeIntervalSince1970: unixSeconds)
    } else {
      return trimmed
    }

    let formatter = DateFormatter()
    formatter.locale = locale
    formatter.timeZone = timeZone
    formatter.dateStyle = .medium
    formatter.timeStyle = .short
    return formatter.string(from: date)
  }

  public static func computeShareExpiryISO8601(
    _ preset: ShareLinkExpiryPreset,
    now: Date = Date()
  ) -> String? {
    let deltaSeconds: TimeInterval
    switch preset {
    case .never:
      return nil
    case .hours24:
      deltaSeconds = 24 * 60 * 60
    case .days7:
      deltaSeconds = 7 * 24 * 60 * 60
    case .days30:
      deltaSeconds = 30 * 24 * 60 * 60
    }
    return OutpostISO8601.format(now.addingTimeInterval(deltaSeconds))
  }

  public static func shortDisplayPath(
    _ fullPath: String?,
    homeDirectoryPath: String = FileManager.default.homeDirectoryForCurrentUser.path
  ) -> String {
    guard let clean = fullPath?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty else {
      return OutpostDriveVocabulary.appName
    }
    var home = homeDirectoryPath
    while home.count > 1 && home.hasSuffix("/") {
      home.removeLast()
    }
    if !home.isEmpty && (clean == home || clean.hasPrefix("\(home)/")) {
      return "~\(clean.dropFirst(home.count))"
    }
    return clean
  }
}
