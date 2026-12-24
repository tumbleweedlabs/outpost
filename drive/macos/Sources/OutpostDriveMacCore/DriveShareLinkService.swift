import Darwin
import Foundation
import OutpostFileProviderCore
import UserNotifications

#if canImport(AppKit)
import AppKit
#endif

// MARK: - Share Link Wire Models (api/openapi.json)

public enum DriveShareLinkStatus: Codable, Equatable, Sendable {
  case active
  case expired
  case revoked
  case targetMissing
  case paused
  case unknown(String)

  public var rawValue: String {
    switch self {
    case .active: return "active"
    case .expired: return "expired"
    case .revoked: return "revoked"
    case .targetMissing: return "target_missing"
    case .paused: return "paused"
    case .unknown(let value): return value
    }
  }

  public init(rawValue: String) {
    switch rawValue.lowercased() {
    case "active": self = .active
    case "expired": self = .expired
    case "revoked": self = .revoked
    case "target_missing": self = .targetMissing
    case "paused": self = .paused
    default: self = .unknown(rawValue)
    }
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    let raw = try container.decode(String.self)
    self.init(rawValue: raw)
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    try container.encode(rawValue)
  }

  public var isActive: Bool {
    self == .active
  }

  /// Unexpired, unrevoked lifecycle states; unknown future statuses fail closed (`false`).
  public var isCurrent: Bool {
    switch self {
    case .active, .paused, .targetMissing:
      return true
    case .expired, .revoked, .unknown:
      return false
    }
  }
}

public enum DriveShareLinkLifecycle: String, Codable, Equatable, Sendable {
  case current
  case archived
}

/// Owner-facing Drive `Share Link` matching `components.schemas.ShareLink` in `api/openapi.json`.
/// Redacts `url` in `debugDescription` because it carries the bearer Share Link token.
public struct DriveShareLink: Codable, Equatable, Sendable, CustomDebugStringConvertible {
  public let id: String
  public let itemId: String
  public let itemName: String?
  public let itemKind: String?
  public let itemPath: String?
  public let label: String
  public let permission: String
  public let status: DriveShareLinkStatus
  public let url: String?
  public let canCopy: Bool
  public let passwordProtected: Bool
  public let canRevealPassword: Bool
  public let viewCount: Int64
  public let downloadCount: Int64
  public let lastAccessedAt: String?
  public let expiresAt: String?
  public let revokedAt: String?
  public let revokedReason: String?
  public let createdAt: String
  public let updatedAt: String

  public enum CodingKeys: String, CodingKey {
    case id
    case itemId = "item_id"
    case itemName = "item_name"
    case itemKind = "item_kind"
    case itemPath = "item_path"
    case label
    case permission
    case status
    case url
    case canCopy = "can_copy"
    case passwordProtected = "password_protected"
    case canRevealPassword = "can_reveal_password"
    case viewCount = "view_count"
    case downloadCount = "download_count"
    case lastAccessedAt = "last_accessed_at"
    case expiresAt = "expires_at"
    case revokedAt = "revoked_at"
    case revokedReason = "revoked_reason"
    case createdAt = "created_at"
    case updatedAt = "updated_at"
  }

  public init(
    id: String,
    itemId: String,
    itemName: String? = nil,
    itemKind: String? = nil,
    itemPath: String? = nil,
    label: String = "",
    permission: String = "read",
    status: DriveShareLinkStatus,
    url: String? = nil,
    canCopy: Bool = false,
    passwordProtected: Bool = false,
    canRevealPassword: Bool = false,
    viewCount: Int64 = 0,
    downloadCount: Int64 = 0,
    lastAccessedAt: String? = nil,
    expiresAt: String? = nil,
    revokedAt: String? = nil,
    revokedReason: String? = nil,
    createdAt: String,
    updatedAt: String
  ) {
    self.id = id
    self.itemId = itemId
    self.itemName = itemName
    self.itemKind = itemKind
    self.itemPath = itemPath
    self.label = label
    self.permission = permission
    self.status = status
    self.url = url
    self.canCopy = canCopy
    self.passwordProtected = passwordProtected
    self.canRevealPassword = canRevealPassword
    self.viewCount = viewCount
    self.downloadCount = downloadCount
    self.lastAccessedAt = lastAccessedAt
    self.expiresAt = expiresAt
    self.revokedAt = revokedAt
    self.revokedReason = revokedReason
    self.createdAt = createdAt
    self.updatedAt = updatedAt
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    itemId = try c.decode(String.self, forKey: .itemId)
    itemName = try c.decodeIfPresent(String.self, forKey: .itemName)
    itemKind = try c.decodeIfPresent(String.self, forKey: .itemKind)
    itemPath = try c.decodeIfPresent(String.self, forKey: .itemPath)
    label = try c.decodeIfPresent(String.self, forKey: .label) ?? ""
    permission = try c.decodeIfPresent(String.self, forKey: .permission) ?? "read"
    status = try c.decode(DriveShareLinkStatus.self, forKey: .status)
    url = try c.decodeIfPresent(String.self, forKey: .url)
    canCopy = try c.decodeIfPresent(Bool.self, forKey: .canCopy) ?? false
    passwordProtected = try c.decodeIfPresent(Bool.self, forKey: .passwordProtected) ?? false
    canRevealPassword = try c.decodeIfPresent(Bool.self, forKey: .canRevealPassword) ?? false
    viewCount = try c.decodeIfPresent(Int64.self, forKey: .viewCount) ?? 0
    downloadCount = try c.decodeIfPresent(Int64.self, forKey: .downloadCount) ?? 0
    lastAccessedAt = try c.decodeIfPresent(String.self, forKey: .lastAccessedAt)
    expiresAt = try c.decodeIfPresent(String.self, forKey: .expiresAt)
    revokedAt = try c.decodeIfPresent(String.self, forKey: .revokedAt)
    revokedReason = try c.decodeIfPresent(String.self, forKey: .revokedReason)
    createdAt = try c.decode(String.self, forKey: .createdAt)
    updatedAt = try c.decode(String.self, forKey: .updatedAt)
  }

  public var debugDescription: String {
    "DriveShareLink(id: \(id), itemId: \(itemId), status: \(status.rawValue), url: \(url == nil ? "nil" : "[REDACTED]"), canCopy: \(canCopy), passwordProtected: \(passwordProtected))"
  }

  /// Resolves a complete, copyable HTTP(S) URL for this `Share Link` when `canCopy` and
  /// `status.isCurrent` are true, resolving relative `/s/<token>` paths against `instanceUrl`.
  public func copyableURL(instanceUrl: String) -> String? {
    guard canCopy, status.isCurrent, let raw = url?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
      return nil
    }
    if raw.hasPrefix("/") {
      let base = OutpostDriveAccountKey.normalizeInstanceUrl(instanceUrl)
      guard !base.isEmpty else { return nil }
      return "\(base)\(raw)"
    }
    guard let parsed = URL(string: raw),
          let scheme = parsed.scheme?.lowercased(),
          scheme == "https" || scheme == "http" else {
      return nil
    }
    return raw
  }
}

public struct DriveShareLinkPage: Codable, Equatable, Sendable {
  public let items: [DriveShareLink]
  public let nextCursor: String?
  public let hasMore: Bool

  public enum CodingKeys: String, CodingKey {
    case items
    case nextCursor = "next_cursor"
    case hasMore = "has_more"
  }

  public init(items: [DriveShareLink] = [], nextCursor: String? = nil, hasMore: Bool = false) {
    self.items = items
    self.nextCursor = nextCursor
    self.hasMore = hasMore
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    items = try c.decodeIfPresent([DriveShareLink].self, forKey: .items) ?? []
    nextCursor = try c.decodeIfPresent(String.self, forKey: .nextCursor)
    hasMore = try c.decodeIfPresent(Bool.self, forKey: .hasMore) ?? false
  }
}

public struct CreateDriveShareLinkRequest: Equatable, Sendable, CustomDebugStringConvertible {
  public let itemId: String
  public let label: String?
  public let password: String?
  public let expiresAt: String?
  public let idempotencyKey: String?

  public init(
    itemId: String,
    label: String? = nil,
    password: String? = nil,
    expiresAt: String? = nil,
    idempotencyKey: String? = nil
  ) {
    self.itemId = itemId
    self.label = label
    self.password = password
    self.expiresAt = expiresAt
    self.idempotencyKey = idempotencyKey
  }

  public var debugDescription: String {
    "CreateDriveShareLinkRequest(itemId: \(itemId), label: \(label ?? "nil"), password: \(password == nil ? "nil" : "[REDACTED]"), expiresAt: \(expiresAt ?? "nil"))"
  }
}

public struct UpdateDriveShareLinkRequest: Equatable, Sendable, CustomDebugStringConvertible {
  public let label: String?
  public let expiresAt: String?
  public let clearExpiration: Bool
  public let password: String?
  public let clearPassword: Bool

  public init(
    label: String? = nil,
    expiresAt: String? = nil,
    clearExpiration: Bool = false,
    password: String? = nil,
    clearPassword: Bool = false
  ) {
    self.label = label
    self.expiresAt = expiresAt
    self.clearExpiration = clearExpiration
    self.password = password
    self.clearPassword = clearPassword
  }

  public var debugDescription: String {
    "UpdateDriveShareLinkRequest(label: \(label ?? "nil"), expiresAt: \(expiresAt ?? "nil"), clearExpiration: \(clearExpiration), password: \(password == nil ? "nil" : "[REDACTED]"), clearPassword: \(clearPassword))"
  }
}

public enum DriveShareLinkError: Error, Equatable, LocalizedError, Sendable {
  case invalidInput(String)
  case itemNotFound(String)
  case shareLinkNotFound(String)
  case apiError(DriveAPIError)

  public var errorDescription: String? {
    switch self {
    case .invalidInput(let detail):
      return detail
    case .itemNotFound(let query):
      return "Drive item '\(query)' was not found."
    case .shareLinkNotFound(let shareId):
      return "Share Link '\(shareId)' was not found."
    case .apiError(let err):
      return err.localizedDescription
    }
  }
}

// MARK: - Share Link CRUD Service

/// Drive `Share Link` CRUD service backed by `/api/v1/shares` (`drive:read` / `drive:write`).
/// Never calls `POST /api/v1/shares/{id}/password/reveal` (excluded from `outpost-drive` scopes).
public final class DriveShareLinkService: @unchecked Sendable {
  public static let maxPageLimit = 200
  private static let maxPaginationPages = 500

  public let httpClient: DriveAuthenticatedHTTPClient
  public let fileProviderStateStore: FileProviderStateStore?
  public let domainController: DriveDomainLifecycleController?

  public init(
    httpClient: DriveAuthenticatedHTTPClient,
    fileProviderStateStore: FileProviderStateStore? = nil,
    domainController: DriveDomainLifecycleController? = nil
  ) {
    self.httpClient = httpClient
    self.fileProviderStateStore = fileProviderStateStore
    self.domainController = domainController
  }

  public func copyableURL(for link: DriveShareLink) -> String? {
    guard let instanceUrl = httpClient.currentInstanceURL() else { return nil }
    return link.copyableURL(instanceUrl: instanceUrl)
  }

  /// Lists one page of Drive `Share Link`s (`GET /api/v1/shares`).
  public func listShareLinksPage(
    lifecycle: DriveShareLinkLifecycle? = nil,
    itemId: String? = nil,
    includeRevoked: Bool = false,
    cursor: String? = nil,
    limit: Int? = nil
  ) async throws -> DriveShareLinkPage {
    if let limit, (limit < 1 || limit > Self.maxPageLimit) {
      throw DriveShareLinkError.invalidInput("Share Link list limit must be between 1 and \(Self.maxPageLimit).")
    }

    var queryItems: [URLQueryItem] = []
    if let itemId = itemId?.trimmingCharacters(in: .whitespacesAndNewlines), !itemId.isEmpty {
      queryItems.append(URLQueryItem(name: "item_id", value: itemId))
    }
    if let lifecycle {
      queryItems.append(URLQueryItem(name: "lifecycle", value: lifecycle.rawValue))
    } else if includeRevoked {
      queryItems.append(URLQueryItem(name: "include_revoked", value: "true"))
    }
    if let cursor = cursor?.trimmingCharacters(in: .whitespacesAndNewlines), !cursor.isEmpty {
      queryItems.append(URLQueryItem(name: "cursor", value: cursor))
    }
    if let limit {
      queryItems.append(URLQueryItem(name: "limit", value: String(limit)))
    }

    let response: FileProviderHttpResponse
    do {
      let (resp, _) = try await httpClient.send(
        method: "GET",
        apiPath: "/api/v1/shares",
        queryItems: queryItems
      )
      response = resp
    } catch let apiErr as DriveAPIError {
      throw DriveShareLinkError.apiError(apiErr)
    }

    guard (200...299).contains(response.statusCode) else {
      throw mapShareAPIError(response, itemId: itemId, shareId: nil)
    }
    do {
      return try JSONDecoder().decode(DriveShareLinkPage.self, from: response.body)
    } catch {
      throw DriveShareLinkError.apiError(.invalidResponse(error.localizedDescription))
    }
  }

  /// Paginates `GET /api/v1/shares` to completion for either `.current` (active/paused/target_missing)
  /// or `.archived` (expired/revoked) links.
  public func listShareLinks(
    lifecycle: DriveShareLinkLifecycle = .current,
    itemId: String? = nil
  ) async throws -> [DriveShareLink] {
    var all: [DriveShareLink] = []
    var cursor: String? = nil
    var seenCursors = Set<String>()

    for _ in 0..<Self.maxPaginationPages {
      let page = try await listShareLinksPage(
        lifecycle: lifecycle,
        itemId: itemId,
        cursor: cursor,
        limit: Self.maxPageLimit
      )
      all.append(contentsOf: page.items)
      if !page.hasMore {
        return all
      }
      guard let next = page.nextCursor?.trimmingCharacters(in: .whitespacesAndNewlines), !next.isEmpty else {
        throw DriveShareLinkError.apiError(.invalidResponse("GET /api/v1/shares returned has_more=true without next_cursor"))
      }
      guard seenCursors.insert(next).inserted else {
        throw DriveShareLinkError.apiError(.invalidResponse("GET /api/v1/shares returned a repeated pagination cursor"))
      }
      cursor = next
    }
    throw DriveShareLinkError.apiError(.invalidResponse("GET /api/v1/shares exceeded \(Self.maxPaginationPages) pages"))
  }

  /// Fetches a single `Share Link` (`GET /api/v1/shares/{id}`).
  public func getShareLink(id shareId: String) async throws -> DriveShareLink {
    let cleanId = shareId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty else {
      throw DriveShareLinkError.invalidInput("Share Link id must not be empty.")
    }
    let response: FileProviderHttpResponse
    do {
      let (resp, _) = try await httpClient.send(
        method: "GET",
        apiPath: "/api/v1/shares/\(percentEncodePathSegment(cleanId))"
      )
      response = resp
    } catch let apiErr as DriveAPIError {
      throw DriveShareLinkError.apiError(apiErr)
    }

    guard (200...299).contains(response.statusCode) else {
      throw mapShareAPIError(response, itemId: nil, shareId: cleanId)
    }
    do {
      return try JSONDecoder().decode(DriveShareLink.self, from: response.body)
    } catch {
      throw DriveShareLinkError.apiError(.invalidResponse(error.localizedDescription))
    }
  }

  /// Creates a read-only Drive `Share Link` (`POST /api/v1/shares`) with optional
  /// label, expiration (`expires_at`), password, and `Idempotency-Key`.
  @discardableResult
  public func createShareLink(_ request: CreateDriveShareLinkRequest) async throws -> DriveShareLink {
    let cleanItemId = request.itemId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanItemId.isEmpty else {
      throw DriveShareLinkError.invalidInput("Share Link item_id must not be empty.")
    }

    var payload: [String: Any] = ["item_id": cleanItemId]
    if let label = request.label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
      payload["label"] = label
    }
    if let password = request.password {
      payload["password"] = password
    }
    if let rawExpires = request.expiresAt {
      let trimmed = rawExpires.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else {
        throw DriveShareLinkError.invalidInput("Share Link expires_at must not be blank.")
      }
      payload["expires_at"] = trimmed
    }

    let body = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
    var headers: [String: String] = ["Content-Type": "application/json"]
    if let key = request.idempotencyKey?.trimmingCharacters(in: .whitespacesAndNewlines), !key.isEmpty {
      headers["Idempotency-Key"] = key
    }

    let response: FileProviderHttpResponse
    do {
      let (resp, _) = try await httpClient.send(
        method: "POST",
        apiPath: "/api/v1/shares",
        headers: headers,
        body: body
      )
      response = resp
    } catch let apiErr as DriveAPIError {
      throw DriveShareLinkError.apiError(apiErr)
    }

    guard (200...299).contains(response.statusCode) else {
      throw mapShareAPIError(response, itemId: cleanItemId, shareId: nil)
    }
    do {
      return try JSONDecoder().decode(DriveShareLink.self, from: response.body)
    } catch {
      throw DriveShareLinkError.apiError(.invalidResponse(error.localizedDescription))
    }
  }

  /// Convenience path-based create helper for CLI `outpost-drive share create <path>`.
  @discardableResult
  public func createShareLink(
    forPath path: String,
    label: String? = nil,
    password: String? = nil,
    expiresAt: String? = nil,
    idempotencyKey: String? = nil
  ) async throws -> DriveShareLink {
    guard let itemId = await resolveItemId(forPath: path) else {
      throw DriveShareLinkError.itemNotFound(path)
    }
    return try await createShareLink(
      CreateDriveShareLinkRequest(
        itemId: itemId,
        label: label,
        password: password,
        expiresAt: expiresAt,
        idempotencyKey: idempotencyKey
      )
    )
  }

  /// Updates an unexpired, unrevoked `Share Link` (`PATCH /api/v1/shares/{id}`).
  @discardableResult
  public func updateShareLink(
    id shareId: String,
    _ request: UpdateDriveShareLinkRequest
  ) async throws -> DriveShareLink {
    let cleanId = shareId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty else {
      throw DriveShareLinkError.invalidInput("Share Link id must not be empty.")
    }
    var payload: [String: Any] = [:]
    if let label = request.label {
      payload["label"] = label
    }
    if let rawExpires = request.expiresAt {
      let trimmed = rawExpires.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else {
        throw DriveShareLinkError.invalidInput("Share Link expires_at must not be blank.")
      }
      payload["expires_at"] = trimmed
    }
    if request.clearExpiration {
      payload["clear_expiration"] = true
    }
    if let password = request.password {
      payload["password"] = password
    }
    if request.clearPassword {
      payload["clear_password"] = true
    }

    let body = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
    let response: FileProviderHttpResponse
    do {
      let (resp, _) = try await httpClient.send(
        method: "PATCH",
        apiPath: "/api/v1/shares/\(percentEncodePathSegment(cleanId))",
        headers: ["Content-Type": "application/json"],
        body: body
      )
      response = resp
    } catch let apiErr as DriveAPIError {
      throw DriveShareLinkError.apiError(apiErr)
    }

    guard (200...299).contains(response.statusCode) else {
      throw mapShareAPIError(response, itemId: nil, shareId: cleanId)
    }
    do {
      return try JSONDecoder().decode(DriveShareLink.self, from: response.body)
    } catch {
      throw DriveShareLinkError.apiError(.invalidResponse(error.localizedDescription))
    }
  }

  /// Permanently revokes a `Share Link` (`DELETE /api/v1/shares/{id}`).
  public func revokeShareLink(id shareId: String) async throws {
    let cleanId = shareId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty else {
      throw DriveShareLinkError.invalidInput("Share Link id must not be empty.")
    }
    let response: FileProviderHttpResponse
    do {
      let (resp, _) = try await httpClient.send(
        method: "DELETE",
        apiPath: "/api/v1/shares/\(percentEncodePathSegment(cleanId))"
      )
      response = resp
    } catch let apiErr as DriveAPIError {
      throw DriveShareLinkError.apiError(apiErr)
    }

    guard (200...299).contains(response.statusCode) else {
      throw mapShareAPIError(response, itemId: nil, shareId: cleanId)
    }
  }

  // MARK: - Helpers

  private func mapShareAPIError(
    _ response: FileProviderHttpResponse,
    itemId: String?,
    shareId: String?
  ) -> DriveShareLinkError {
    let mapped = httpClient.mapErrorResponse(response)
    if case .notFound = mapped {
      if let shareId {
        return .shareLinkNotFound(shareId)
      }
      if let itemId {
        return .itemNotFound(itemId)
      }
    }
    return .apiError(mapped)
  }

  private func resolveItemId(forPath rawPath: String) async -> String? {
    guard let stateStore = fileProviderStateStore else { return nil }
    var candidate = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
    if let mountPath = (try? await domainController?.mountpointURL())?.path {
      let cleanMount = mountPath.hasSuffix("/") ? String(mountPath.dropLast()) : mountPath
      if candidate.hasPrefix("\(cleanMount)/") {
        candidate = String(candidate.dropFirst(cleanMount.count + 1))
      }
    }
    let trimmed = candidate.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    guard !trimmed.isEmpty else { return nil }

    let cached = DriveItemHierarchyResolver.loadCachedItems(from: stateStore)
    if cached[trimmed] != nil {
      return trimmed
    }
    for item in cached.values {
      let itemPath = (item.path ?? item.name).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
      if itemPath == trimmed {
        return item.id
      }
    }
    return nil
  }

  private func percentEncodePathSegment(_ raw: String) -> String {
    var allowed = CharacterSet.urlPathAllowed
    allowed.remove(charactersIn: "/")
    return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? raw
  }
}

// MARK: - Clipboard & Notification Protocols (Extension-Safe + Testable)

public protocol DrivePasteboardWriting: Sendable {
  @discardableResult
  func copyString(_ value: String) -> Bool
}

public struct SystemDrivePasteboardWriter: DrivePasteboardWriting {
  public init() {}

  @discardableResult
  public func copyString(_ value: String) -> Bool {
    #if canImport(AppKit)
    let pb = NSPasteboard.general
    pb.clearContents()
    return pb.setString(value, forType: .string)
    #else
    return false
    #endif
  }
}

public protocol DriveUserNotificationPosting: Sendable {
  func postShareLinkCopiedNotification(
    itemName: String,
    shareURL: String,
    handoffId: String
  ) async throws
}

public struct SystemDriveUserNotificationPoster: DriveUserNotificationPosting {
  public init() {}

  public func postShareLinkCopiedNotification(
    itemName: String,
    shareURL: String,
    handoffId: String
  ) async throws {
    let center = UNUserNotificationCenter.current()
    let settings = await center.notificationSettings()
    if settings.authorizationStatus == .notDetermined {
      _ = try? await center.requestAuthorization(options: [.alert, .sound])
    }
    let content = UNMutableNotificationContent()
    content.title = "Share Link Copied"
    content.body = "Copied Share Link for \(itemName) to clipboard."
    content.userInfo = [
      "handoff_id": handoffId,
      "item_name": itemName,
    ]
    let request = UNNotificationRequest(
      identifier: "com.tumbleweedlabs.outpost.drive.share-link.\(handoffId)",
      content: content,
      trigger: nil
    )
    try await center.add(request)
  }
}

// MARK: - Copy Share Link Handoff Receiver (App Group + XPC Acceleration)

/// Receives *Copy Share Link* hand-offs written by `OutpostDriveFileProvider.appex` into
/// the canonical App Group `ShareLinkHandoffStore` (both at app launch and live on change
/// signals, with restricted XPC accelerating live delivery), writes `NSPasteboard.general`,
/// and posts a `UNUserNotificationCenter` toast with guaranteed single-delivery semantics.
public final class DriveShareLinkHandoffReceiver: @unchecked Sendable {
  public let config: OutpostDriveMacConfig
  public let layout: OutpostDriveAppGroupLayout
  public let handoffStore: ShareLinkHandoffStore
  public let preferencesStore: DrivePreferencesStore
  public let xpcClient: DriveExtensionXPCClient?
  public let pasteboard: DrivePasteboardWriting
  public let notificationPoster: DriveUserNotificationPosting
  private let clock: @Sendable () -> Date
  private let deliveryGate = HandoffDeliveryGate()
  private let copiedMemoryLock = NSLock()
  private var copiedHandoffIdsInMemory: Set<String> = []

  public init(
    config: OutpostDriveMacConfig = .resolve(),
    layout: OutpostDriveAppGroupLayout,
    handoffStore: ShareLinkHandoffStore? = nil,
    preferencesStore: DrivePreferencesStore? = nil,
    xpcClient: DriveExtensionXPCClient? = nil,
    pasteboard: DrivePasteboardWriting = SystemDrivePasteboardWriter(),
    notificationPoster: DriveUserNotificationPosting = SystemDriveUserNotificationPoster(),
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.config = config
    self.layout = layout
    self.handoffStore = handoffStore ?? ShareLinkHandoffStore(layout: layout)
    self.preferencesStore = preferencesStore ?? DrivePreferencesStore(layout: layout)
    self.xpcClient = xpcClient
    self.pasteboard = pasteboard
    self.notificationPoster = notificationPoster
    self.clock = clock
  }

  /// Processes pending Copy Share Link hand-offs (optionally pulling live records from
  /// restricted extension XPC first to accelerate delivery before claiming atomically via
  /// the canonical App Group `ShareLinkHandoffStore`).
  @discardableResult
  public func processPendingHandoffs(
    specificHandoffId: String? = nil,
    useXPCAcceleration: Bool = true
  ) async -> [ShareLinkClipboardHandoffRecord] {
    await deliveryGate.withExclusiveAccess {
      let now = OutpostISO8601.format(self.clock())

      // Optional live XPC acceleration: merge any pending records returned by the extension
      // into the canonical App Group store (only if not already present/delivered).
      if useXPCAcceleration, let xpcClient = self.xpcClient,
         let batch = try? await xpcClient.drainPendingShareLinkHandoffs() {
        let existingIds = Set((self.handoffStore.load()?.records ?? []).map(\.handoffId))
        for record in batch.records where record.status == .pending && !record.isExpired(asOf: now) {
          if !existingIds.contains(record.handoffId) {
            try? self.handoffStore.enqueue(record, now: now)
          }
        }
      }

      let pending = self.handoffStore.pendingRecords(asOf: now)
      guard !pending.isEmpty else {
        // Prune only when expired/delivered records actually exist (updateIfNeeded avoids rewriting
        // an already-clean file so DispatchSource watchers settle with zero spin loop — H1).
        try? self.handoffStore.pruneExpiredAndDelivered(asOf: now, now: now)
        return []
      }

      // Select the single authoritative link to place on the clipboard (M1):
      // - If a specific handoffId was clicked/requested, copy ONLY that record.
      // - Otherwise, copy ONLY the newest pending record by createdAt (last in list on tie).
      // Any older pending records are marked delivered/superseded without clobbering the clipboard.
      let targetRecord: ShareLinkClipboardHandoffRecord?
      let supersededRecords: [ShareLinkClipboardHandoffRecord]
      if let specificHandoffId,
         let match = pending.first(where: { $0.handoffId == specificHandoffId }) {
        targetRecord = match
        supersededRecords = pending.filter { $0.handoffId != specificHandoffId }
      } else {
        let sortedByTime = pending.sorted { lhs, rhs in
          let lDate = OutpostISO8601.parse(lhs.createdAt)
          let rDate = OutpostISO8601.parse(rhs.createdAt)
          if let lDate, let rDate, lDate != rDate {
            return lDate < rDate
          }
          if lhs.createdAt != rhs.createdAt {
            return lhs.createdAt < rhs.createdAt
          }
          return lhs.handoffId < rhs.handoffId
        }
        targetRecord = sortedByTime.last
        supersededRecords = Array(sortedByTime.dropLast())
      }

      let notificationsEnabled = self.preferencesStore.load(defaultNow: now).notificationsEnabled
      var delivered: [ShareLinkClipboardHandoffRecord] = []

      for older in supersededRecords {
        _ = try? self.handoffStore.markDelivered(handoffId: older.handoffId, now: now)
      }

      if let record = targetRecord {
        let alreadyCopied = self.copiedMemoryLock.withLock {
          self.copiedHandoffIdsInMemory.contains(record.handoffId)
        }
        let copiedOK: Bool
        if alreadyCopied {
          copiedOK = true
        } else {
          copiedOK = self.pasteboard.copyString(record.shareUrl)
          if copiedOK {
            self.copiedMemoryLock.withLock {
              _ = self.copiedHandoffIdsInMemory.insert(record.handoffId)
            }
          }
        }

        if !copiedOK {
          _ = try? self.handoffStore.markFailed(
            handoffId: record.handoffId,
            errorMessage: "Failed to write Share Link URL to system pasteboard.",
            now: now
          )
        } else if let marked = try? self.handoffStore.markDelivered(handoffId: record.handoffId, now: now) {
          delivered.append(marked)
          if notificationsEnabled {
            try? await self.notificationPoster.postShareLinkCopiedNotification(
              itemName: marked.itemName,
              shareURL: marked.shareUrl,
              handoffId: marked.handoffId
            )
          }
        }
      }

      try? self.handoffStore.pruneExpiredAndDelivered(asOf: now, now: now)
      return delivered
    }
  }

  /// Handles an incoming `outpost-drive://copy-share-link?handoff_id=...` wake URL in
  /// `Outpost Drive.app`, delivering the clipboard handoff immediately.
  @discardableResult
  public func handleIncomingURL(_ url: URL) async -> [ShareLinkClipboardHandoffRecord]? {
    guard case .copyShareLink(let handoffId) = OutpostDriveCustomURL.parse(
      url,
      expectedScheme: config.urlScheme
    ) else {
      return nil
    }
    return await processPendingHandoffs(specificHandoffId: handoffId, useXPCAcceleration: true)
  }

  /// Event-driven watcher (`DispatchSource.makeFileSystemObjectSource`, zero `sleep`) over
  /// the App Group container that automatically delivers any newly enqueued Copy Share Link
  /// hand-off records and yields each delivered batch.
  public func watchAndDeliverHandoffs() -> AsyncStream<[ShareLinkClipboardHandoffRecord]> {
    AsyncStream { continuation in
      let watchQueue = DispatchQueue(label: "com.tumbleweedlabs.outpost.drive.share-handoff-watch")
      try? FileManager.default.createDirectory(at: layout.rootDirectoryURL, withIntermediateDirectories: true)

      let state = HandoffWatchState()
      var triggerCont: AsyncStream<Void>.Continuation?
      let triggerStream = AsyncStream<Void>(bufferingPolicy: .bufferingNewest(1)) { cont in
        triggerCont = cont
      }

      let consumer = Task { [weak self] in
        for await _ in triggerStream {
          guard let self, !Task.isCancelled else { break }
          let delivered = await self.processPendingHandoffs(useXPCAcceleration: true)
          if !delivered.isEmpty {
            continuation.yield(delivered)
          }
        }
      }
      if let triggerCont {
        state.setConsumer(triggerCont, task: consumer)
      }

      let fd = layout.rootDirectoryURL.withUnsafeFileSystemRepresentation { ptr -> Int32 in
        guard let ptr else { return -1 }
        return Darwin.open(ptr, O_EVTONLY)
      }
      if fd >= 0 {
        let source = DispatchSource.makeFileSystemObjectSource(
          fileDescriptor: fd,
          eventMask: [.write, .rename, .extend, .attrib, .delete],
          queue: watchQueue
        )
        source.setEventHandler {
          state.notifyChange()
        }
        source.setCancelHandler {
          _ = Darwin.close(fd)
        }
        source.resume()
        state.setSource(source)
      }

      // Process any handoffs already waiting at startup immediately.
      state.notifyChange()

      continuation.onTermination = { _ in
        state.stopAll()
      }
    }
  }
}

private final class HandoffDeliveryGate: @unchecked Sendable {
  private let lock = NSLock()
  private var locked = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  func withExclusiveAccess<T: Sendable>(_ body: @Sendable () async -> T) async -> T {
    await acquire()
    defer { release() }
    return await body()
  }

  private func acquire() async {
    let immediate = lock.withLock { () -> Bool in
      if !locked {
        locked = true
        return true
      }
      return false
    }
    if immediate { return }
    await withCheckedContinuation { cont in
      let resumeNow = lock.withLock { () -> Bool in
        if !locked {
          locked = true
          return true
        }
        waiters.append(cont)
        return false
      }
      if resumeNow { cont.resume() }
    }
  }

  private func release() {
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

private final class HandoffWatchState: @unchecked Sendable {
  private let lock = NSLock()
  private var source: DispatchSourceFileSystemObject?
  private var triggerContinuation: AsyncStream<Void>.Continuation?
  private var consumerTask: Task<Void, Never>?

  func setConsumer(_ cont: AsyncStream<Void>.Continuation, task: Task<Void, Never>) {
    lock.withLock {
      triggerContinuation = cont
      consumerTask = task
    }
  }

  func setSource(_ src: DispatchSourceFileSystemObject) {
    lock.withLock { source = src }
  }

  func notifyChange() {
    let cont = lock.withLock { triggerContinuation }
    cont?.yield(())
  }

  func stopAll() {
    let (src, cont, task) = lock.withLock {
      () -> (DispatchSourceFileSystemObject?, AsyncStream<Void>.Continuation?, Task<Void, Never>?) in
      let s = source
      let c = triggerContinuation
      let t = consumerTask
      source = nil
      triggerContinuation = nil
      consumerTask = nil
      return (s, c, t)
    }
    cont?.finish()
    task?.cancel()
    src?.cancel()
  }
}
