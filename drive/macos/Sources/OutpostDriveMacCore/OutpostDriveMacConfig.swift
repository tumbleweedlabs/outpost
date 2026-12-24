import CryptoKit
import Foundation
import OutpostAuthStoreCore

/// Canonical macOS Outpost Drive bundle, App Group, Keychain, XPC, decoration,
/// and URL-scheme configuration resolved from `Info.plist` (or debug/test overrides).
public struct OutpostDriveMacConfig: Sendable, Codable, Equatable {
  public static let defaultTeamID = "89YC3TME7T"
  public static let defaultAppBundleID = "com.tumbleweedlabs.outpost.drive"
  public static let defaultDomainDisplayName = "Outpost Drive"
  public static let defaultURLScheme = "outpost-drive"

  public let teamID: String
  public let appBundleID: String
  public let extensionBundleID: String
  public let cliBundleID: String
  public let appGroupID: String
  public let keychainAccessGroup: String
  public let domainIdentifier: String
  public let domainDisplayName: String
  public let xpcServiceName: String
  public let urlScheme: String
  public let copyShareLinkActionIdentifier: String
  public let conflictDecorationIdentifier: String
  public let syncErrorDecorationIdentifier: String
  public let shareLinkDecorationIdentifier: String

  public init(
    teamID: String = OutpostDriveMacConfig.defaultTeamID,
    appBundleID: String = OutpostDriveMacConfig.defaultAppBundleID,
    appGroupID: String? = nil,
    keychainAccessGroup: String? = nil,
    domainIdentifier: String? = nil,
    domainDisplayName: String = OutpostDriveMacConfig.defaultDomainDisplayName,
    urlScheme: String = OutpostDriveMacConfig.defaultURLScheme
  ) {
    let trimmedTeam = teamID.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedBundle = appBundleID.trimmingCharacters(in: .whitespacesAndNewlines)
    let effectiveTeam = Self.isValidAppleTeamID(trimmedTeam) ? trimmedTeam : Self.defaultTeamID
    let effectiveBundle = trimmedBundle.isEmpty ? Self.defaultAppBundleID : trimmedBundle
    let effectiveExtBundle = "\(effectiveBundle).file-provider"
    let defaultGroup = "\(effectiveTeam).\(effectiveBundle)"

    self.teamID = effectiveTeam
    self.appBundleID = effectiveBundle
    self.extensionBundleID = effectiveExtBundle
    self.cliBundleID = "\(effectiveBundle).cli"
    self.appGroupID = Self.validTeamPrefixedGroup(appGroupID) ?? defaultGroup
    self.keychainAccessGroup = Self.validTeamPrefixedGroup(keychainAccessGroup) ?? defaultGroup
    self.domainIdentifier = domainIdentifier ?? "\(effectiveBundle).domain"
    self.domainDisplayName = domainDisplayName
    self.xpcServiceName = "\(effectiveBundle).control"
    self.urlScheme = urlScheme
    self.copyShareLinkActionIdentifier = "\(effectiveBundle).action.copy-share-link"
    self.conflictDecorationIdentifier = "\(effectiveExtBundle).conflict"
    self.syncErrorDecorationIdentifier = "\(effectiveExtBundle).sync-error"
    self.shareLinkDecorationIdentifier = "\(effectiveExtBundle).share-link"
  }

  /// Validates Apple's 10-character uppercase alphanumeric Team ID format so
  /// iOS-style `group.*` prefixes are never mistaken for a macOS Team ID.
  public static func isValidAppleTeamID(_ candidate: String) -> Bool {
    guard candidate.count == 10 else { return false }
    return candidate.unicodeScalars.allSatisfy { scalar in
      (scalar.value >= 0x30 && scalar.value <= 0x39) || // 0-9
      (scalar.value >= 0x41 && scalar.value <= 0x5A)    // A-Z
    }
  }

  private static func validTeamPrefixedGroup(_ raw: String?) -> String? {
    guard let resolved = OutpostAppGroupProbe.resolveAppGroupIdentifier(raw),
          let dotIndex = resolved.firstIndex(of: ".") else {
      return nil
    }
    let prefix = String(resolved[..<dotIndex])
    let suffix = String(resolved[resolved.index(after: dotIndex)...])
    guard isValidAppleTeamID(prefix), !suffix.isEmpty else {
      return nil
    }
    return resolved
  }

  public static func resolve(
    bundle: Bundle = .main,
    environment: [String: String]? = nil
  ) -> OutpostDriveMacConfig {
    let effectiveEnv: [String: String]
    if let environment {
      effectiveEnv = environment
    } else {
      #if DEBUG
      effectiveEnv = ProcessInfo.processInfo.environment
      #else
      effectiveEnv = [:]
      #endif
    }
    return resolve(infoDictionary: bundle.infoDictionary, environment: effectiveEnv)
  }

  public static func resolve(
    infoDictionary: [String: Any]?,
    environment: [String: String]
  ) -> OutpostDriveMacConfig {
    let envTeam = environment["OUTPOST_DRIVE_TEAM_ID"]?.trimmingCharacters(in: .whitespacesAndNewlines)
    let envBundle = environment["OUTPOST_DRIVE_APP_BUNDLE_ID"]?.trimmingCharacters(in: .whitespacesAndNewlines)
    let envAppGroup = validTeamPrefixedGroup(environment["OUTPOST_DRIVE_APP_GROUP"])
    let envKeychainGroup = validTeamPrefixedGroup(environment["OUTPOST_DRIVE_KEYCHAIN_ACCESS_GROUP"])

    let plistAppGroup = validTeamPrefixedGroup(
      OutpostAppGroupProbe.resolveAppGroupIdentifier(in: infoDictionary, profile: .drive)
    )
    let plistKeychainGroup = validTeamPrefixedGroup(
      infoDictionary?["OutpostKeychainAccessGroup"] as? String
    )
    let plistBundleID = OutpostAppGroupProbe.resolveAppGroupIdentifier(
      infoDictionary?["OutpostBundleIdentifier"] as? String
    )

    var resolvedTeam = (envTeam.map(isValidAppleTeamID) == true) ? envTeam! : ""
    var resolvedBundle = (envBundle?.isEmpty == false) ? envBundle! : (plistBundleID ?? "")

    if let effectiveGroup = envAppGroup ?? plistAppGroup,
       let dotIndex = effectiveGroup.firstIndex(of: ".") {
      let prefix = String(effectiveGroup[..<dotIndex])
      let suffix = String(effectiveGroup[effectiveGroup.index(after: dotIndex)...])
      if resolvedTeam.isEmpty && isValidAppleTeamID(prefix) {
        resolvedTeam = prefix
      }
      if resolvedBundle.isEmpty && !suffix.isEmpty {
        resolvedBundle = suffix
      }
    }

    if resolvedBundle.isEmpty,
       let rawCFBundle = infoDictionary?["CFBundleIdentifier"] as? String {
      if rawCFBundle.hasSuffix(".file-provider") {
        resolvedBundle = String(rawCFBundle.dropLast(".file-provider".count))
      } else if rawCFBundle.hasSuffix(".cli") {
        resolvedBundle = String(rawCFBundle.dropLast(".cli".count))
      } else if rawCFBundle.hasSuffix(".cli-bin") {
        resolvedBundle = String(rawCFBundle.dropLast(".cli-bin".count))
      } else if rawCFBundle.contains("outpost") {
        resolvedBundle = rawCFBundle
      }
    }

    return OutpostDriveMacConfig(
      teamID: resolvedTeam.isEmpty ? defaultTeamID : resolvedTeam,
      appBundleID: resolvedBundle.isEmpty ? defaultAppBundleID : resolvedBundle,
      appGroupID: envAppGroup ?? plistAppGroup,
      keychainAccessGroup: envKeychainGroup ?? plistKeychainGroup ?? envAppGroup ?? plistAppGroup
    )
  }
}

/// Canonical `(instance_url, user_id)` account scope key (ADR-0039) so local durable
/// App Group state stays additive for future multi-account mounts.
public struct OutpostDriveAccountKey: Codable, Hashable, Equatable, Sendable {
  public let instanceUrl: String
  public let userId: String

  public enum CodingKeys: String, CodingKey {
    case instanceUrl = "instance_url"
    case userId = "user_id"
  }

  public init(instanceUrl: String, userId: String) {
    self.instanceUrl = Self.normalizeInstanceUrl(instanceUrl)
    self.userId = userId.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let rawUrl = try container.decode(String.self, forKey: .instanceUrl)
    let rawUser = try container.decode(String.self, forKey: .userId)
    self.init(instanceUrl: rawUrl, userId: rawUser)
  }

  /// Deterministic 32-char lowercase hex slug safe for filenames and directories.
  public var storageSlug: String {
    let payload = "\(instanceUrl)\u{0}\(userId)"
    let digest = SHA256.hash(data: Data(payload.utf8))
    return digest.prefix(16).map { String(format: "%02x", $0) }.joined()
  }

  public static func normalizeInstanceUrl(_ raw: String) -> String {
    var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    while trimmed.hasSuffix("/") {
      trimmed.removeLast()
    }
    guard var components = URLComponents(string: trimmed) else {
      return trimmed
    }
    if let scheme = components.scheme {
      components.scheme = scheme.lowercased()
    }
    if let host = components.host {
      components.host = host.lowercased()
    }
    var normalized = components.string ?? trimmed
    while normalized.hasSuffix("/") {
      normalized.removeLast()
    }
    return normalized
  }
}
