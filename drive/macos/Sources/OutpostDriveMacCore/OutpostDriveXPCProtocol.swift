import Foundation

/// Restricted `NSFileProviderServicing` XPC protocol (`isRestricted = true`) exported by
/// `OutpostDriveFileProvider.appex` and consumed by `Outpost Drive.app` and the in-bundle
/// `Contents/MacOS/outpost-drive` CLI (verified in `drive/macos/README.md`).
///
/// Every reply carries a UTF-8 JSON string encoded with `OutpostDriveXPCCodec` so
/// cross-process payloads stay versioned and free of fragile `NSSecureCoding` class graphs.
@objc public protocol OutpostDriveExtensionXPCProtocol {
  /// Health check returning JSON `XPCExtensionPingResponse`.
  func ping(reply: @escaping @Sendable (String) -> Void)

  /// Notifies the extension that App Group control state (pause/resume, Available Offline
  /// marks, Trash confirmations, or conflict resolution intents) changed. Returns `XPCSimpleAck`.
  func notifyControlStateChanged(reply: @escaping @Sendable (String) -> Void)

  /// Returns JSON `XPCShareLinkHandoffBatch` of pending Copy Share Link clipboard handoffs
  /// to accelerate live delivery alongside the canonical App Group handoff store.
  func drainPendingShareLinkHandoffs(reply: @escaping @Sendable (String) -> Void)

  /// Returns JSON `XPCExtensionDiagnosticsResponse` collected inside the `.appex` sandbox.
  func fetchDiagnostics(reply: @escaping @Sendable (String) -> Void)

  /// Triggers an immediate check/enforcement of any pending revocation marker inside `.appex`.
  func triggerRevocationCheck(reason: String, reply: @escaping @Sendable (String) -> Void)

  /// Fallback token bridge for bare `Contents/MacOS/outpost-drive` (which cannot claim
  /// `keychain-access-groups` per Apple TN3125 and spike #1346). Returns JSON
  /// `XPCCredentialFallbackResponse`.
  func requestCredentialTokenForCLI(reply: @escaping @Sendable (String) -> Void)
}

public enum OutpostDriveXPCInterface {
  public static func makeExtensionInterface() -> NSXPCInterface {
    NSXPCInterface(with: OutpostDriveExtensionXPCProtocol.self)
  }
}

public enum OutpostDriveXPCCodecError: Error, Equatable, Sendable {
  case invalidUTF8
}

public enum OutpostDriveXPCCodec {
  public static func encode<T: Encodable>(_ value: T) throws -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    let data = try encoder.encode(value)
    guard let text = String(data: data, encoding: .utf8) else {
      throw OutpostDriveXPCCodecError.invalidUTF8
    }
    return text
  }

  public static func decode<T: Decodable>(_ type: T.Type, from json: String) throws -> T {
    guard let data = json.data(using: .utf8) else {
      throw OutpostDriveXPCCodecError.invalidUTF8
    }
    return try JSONDecoder().decode(type, from: data)
  }
}

public struct XPCExtensionPingResponse: Codable, Equatable, Sendable {
  public let schemaVersion: Int
  public let ok: Bool
  public let extensionBundleId: String
  public let domainIdentifier: String
  public let supportsSyncingTrash: Bool
  public let isPaused: Bool
  public let appGroupReadable: Bool
  public let pendingShareLinkHandoffs: Int

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case ok
    case extensionBundleId = "extension_bundle_id"
    case domainIdentifier = "domain_identifier"
    case supportsSyncingTrash = "supports_syncing_trash"
    case isPaused = "is_paused"
    case appGroupReadable = "app_group_readable"
    case pendingShareLinkHandoffs = "pending_share_link_handoffs"
  }

  public init(
    schemaVersion: Int = 1,
    ok: Bool,
    extensionBundleId: String,
    domainIdentifier: String,
    supportsSyncingTrash: Bool,
    isPaused: Bool,
    appGroupReadable: Bool,
    pendingShareLinkHandoffs: Int
  ) {
    self.schemaVersion = schemaVersion
    self.ok = ok
    self.extensionBundleId = extensionBundleId
    self.domainIdentifier = domainIdentifier
    self.supportsSyncingTrash = supportsSyncingTrash
    self.isPaused = isPaused
    self.appGroupReadable = appGroupReadable
    self.pendingShareLinkHandoffs = pendingShareLinkHandoffs
  }
}

public struct XPCSimpleAck: Codable, Equatable, Sendable {
  public let schemaVersion: Int
  public let ok: Bool
  public let message: String?

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case ok
    case message
  }

  public init(schemaVersion: Int = 1, ok: Bool, message: String? = nil) {
    self.schemaVersion = schemaVersion
    self.ok = ok
    self.message = message
  }
}

public struct XPCShareLinkHandoffBatch: Codable, Equatable, Sendable {
  public let schemaVersion: Int
  public let records: [ShareLinkClipboardHandoffRecord]

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case records
  }

  public init(schemaVersion: Int = 1, records: [ShareLinkClipboardHandoffRecord]) {
    self.schemaVersion = schemaVersion
    self.records = records
  }
}

public struct XPCExtensionDiagnosticsResponse: Codable, Equatable, Sendable {
  public let schemaVersion: Int
  public let ok: Bool
  public let appGroupOk: Bool
  public let keychainOk: Bool
  public let supportsSyncingTrash: Bool
  public let lastError: String?

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case ok
    case appGroupOk = "app_group_ok"
    case keychainOk = "keychain_ok"
    case supportsSyncingTrash = "supports_syncing_trash"
    case lastError = "last_error"
  }

  public init(
    schemaVersion: Int = 1,
    ok: Bool,
    appGroupOk: Bool,
    keychainOk: Bool,
    supportsSyncingTrash: Bool,
    lastError: String? = nil
  ) {
    self.schemaVersion = schemaVersion
    self.ok = ok
    self.appGroupOk = appGroupOk
    self.keychainOk = keychainOk
    self.supportsSyncingTrash = supportsSyncingTrash
    self.lastError = lastError
  }
}

public struct XPCCredentialFallbackResponse: Codable, Equatable, Sendable {
  public let schemaVersion: Int
  public let ok: Bool
  public let instanceUrl: String?
  public let accessToken: String?
  public let userId: String?
  public let familyId: String?
  public let errorCode: String?
  public let message: String?

  public enum CodingKeys: String, CodingKey {
    case schemaVersion = "schema_version"
    case ok
    case instanceUrl = "instance_url"
    case accessToken = "access_token"
    case userId = "user_id"
    case familyId = "family_id"
    case errorCode = "error_code"
    case message
  }

  public init(
    schemaVersion: Int = 1,
    ok: Bool,
    instanceUrl: String? = nil,
    accessToken: String? = nil,
    userId: String? = nil,
    familyId: String? = nil,
    errorCode: String? = nil,
    message: String? = nil
  ) {
    self.schemaVersion = schemaVersion
    self.ok = ok
    self.instanceUrl = instanceUrl
    self.accessToken = accessToken
    self.userId = userId
    self.familyId = familyId
    self.errorCode = errorCode
    self.message = message
  }
}

public enum OpenUITab: String, Codable, Equatable, Sendable, CaseIterable {
  case status
  case offline
  case conflicts
  case shares
  case preferences
}

/// Custom URL-scheme wake protocol (`outpost-drive://...`) verified in spike #1346
/// for waking the closed companion menu-bar app from `.appex` or CLI.
public enum OutpostDriveCustomURL: Equatable, Sendable {
  case copyShareLink(handoffId: String)
  case openUI(tab: OpenUITab, requestId: String?, itemId: String?)

  public static func copyShareLinkURL(
    scheme: String = OutpostDriveMacConfig.defaultURLScheme,
    handoffId: String
  ) -> URL? {
    var components = URLComponents()
    components.scheme = scheme
    components.host = "copy-share-link"
    components.queryItems = [
      URLQueryItem(name: "handoff_id", value: handoffId),
    ]
    return components.url
  }

  public static func openUIURL(
    scheme: String = OutpostDriveMacConfig.defaultURLScheme,
    tab: OpenUITab,
    requestId: String? = nil,
    itemId: String? = nil
  ) -> URL? {
    var components = URLComponents()
    components.scheme = scheme
    components.host = "open-ui"
    var items = [URLQueryItem(name: "tab", value: tab.rawValue)]
    if let requestId, !requestId.isEmpty {
      items.append(URLQueryItem(name: "request_id", value: requestId))
    }
    if let itemId, !itemId.isEmpty {
      items.append(URLQueryItem(name: "item_id", value: itemId))
    }
    components.queryItems = items
    return components.url
  }

  public static func parse(
    _ url: URL,
    expectedScheme: String = OutpostDriveMacConfig.defaultURLScheme
  ) -> OutpostDriveCustomURL? {
    guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
          components.scheme?.lowercased() == expectedScheme.lowercased(),
          let host = components.host?.lowercased() else {
      return nil
    }
    let queryMap = Dictionary(
      (components.queryItems ?? []).compactMap { item -> (String, String)? in
        guard let value = item.value else { return nil }
        return (item.name, value)
      },
      uniquingKeysWith: { _, latest in latest }
    )

    switch host {
    case "copy-share-link":
      guard let handoffId = queryMap["handoff_id"], !handoffId.isEmpty else {
        return nil
      }
      return .copyShareLink(handoffId: handoffId)
    case "open-ui":
      let tab = queryMap["tab"].flatMap(OpenUITab.init(rawValue:)) ?? .status
      return .openUI(
        tab: tab,
        requestId: queryMap["request_id"],
        itemId: queryMap["item_id"]
      )
    default:
      return nil
    }
  }
}
