import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostFileProviderCore
import OutpostTusCore

public enum DriveAPIError: Error, Equatable, LocalizedError, Sendable {
  case unauthenticated
  case revoked(action: DriveRevocationAction)
  case invalidInstanceURL(String)
  case appTooOld(minProtocolRevision: Int?, message: String?)
  case versionConflict(currentETag: String?, message: String?)
  case filenameCollision(existingName: String?, message: String?)
  case sharingPaused(message: String)
  case notFound(message: String)
  case httpError(statusCode: Int, code: String?, message: String)
  case invalidResponse(String)
  case networkError(String)
  case configurationError(String)

  public var errorDescription: String? {
    switch self {
    case .unauthenticated:
      return "Outpost Drive is signed out. Sign in first."
    case .revoked(let action):
      return action == .wipe
        ? "This device's Outpost Drive session was revoked and requires a full wipe."
        : "This device's Outpost Drive session was locked pending re-sign-in."
    case .invalidInstanceURL(let url):
      return "Invalid Outpost Instance URL '\(url)'."
    case .appTooOld(let minRev, let message):
      if let message, !message.isEmpty { return message }
      if let minRev {
        return "This version of Outpost Drive is too old (server requires Drive protocol revision \(minRev))."
      }
      return "This version of Outpost Drive is too old for this Instance."
    case .versionConflict(_, let message):
      return message ?? "The file changed on your Outpost server."
    case .filenameCollision(let existingName, let message):
      if let message, !message.isEmpty { return message }
      if let existingName, !existingName.isEmpty {
        return "An item named '\(existingName)' already exists in this folder."
      }
      return "An item with that name already exists in this folder."
    case .sharingPaused(let message):
      return message
    case .notFound(let message):
      return message
    case .httpError(let status, _, let message):
      return message.isEmpty ? "Outpost server returned HTTP \(status)." : message
    case .invalidResponse(let detail):
      return "Invalid server response: \(detail)"
    case .networkError(let detail):
      return detail
    case .configurationError(let detail):
      return detail
    }
  }
}

/// Shared authenticated Drive HTTP + streaming `tus` v1.0 executor used by
/// `DriveConflictResolutionService` and `DriveShareLinkService`:
/// - Uses `OutpostDriveCustomCAStore`'s `OutpostURLSessionFactory` (OS roots + custom CA PEM)
/// - Attaches `Authorization: Bearer` and `X-Outpost-Drive-Protocol`
/// - Performs a single forced refresh retry on HTTP `401`
/// - Records `426 app_too_old` in `ControlStateStore` without revoking tokens or wiping data
/// - Dispatches synchronous I/O onto a dedicated concurrent queue so Swift's cooperative
///   async pool is never blocked.
public final class DriveAuthenticatedHTTPClient: @unchecked Sendable {
  public let authStore: OutpostAuthStoreCore
  public let customCAStore: OutpostDriveCustomCAStore
  public let controlStateStore: ControlStateStore
  public let domainController: DriveDomainLifecycleController?
  public let protocolRevision: Int

  private let httpClientOverride: FileProviderHttpClient?
  private let sessionFactoryOverride: OutpostURLSessionFactoring?
  private let clock: @Sendable () -> Date
  private let ioQueue = DispatchQueue(
    label: "com.tumbleweedlabs.outpost.drive.authenticated-http",
    attributes: .concurrent
  )

  public init(
    authStore: OutpostAuthStoreCore,
    customCAStore: OutpostDriveCustomCAStore,
    controlStateStore: ControlStateStore,
    domainController: DriveDomainLifecycleController? = nil,
    protocolRevision: Int = RefreshOptions.defaultProtocolRevision,
    httpClientOverride: FileProviderHttpClient? = nil,
    sessionFactoryOverride: OutpostURLSessionFactoring? = nil,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.authStore = authStore
    self.customCAStore = customCAStore
    self.controlStateStore = controlStateStore
    self.domainController = domainController
    self.protocolRevision = protocolRevision
    self.httpClientOverride = httpClientOverride
    self.sessionFactoryOverride = sessionFactoryOverride
    self.clock = clock
  }

  public func currentInstanceURL() -> String? {
    if case .ok(let record) = authStore.readCredentials() {
      return record.instanceUrl
    }
    return authStore.getSignInMarker().instanceUrl
  }

  /// Returns the currently signed-in `(instance_url, user_id)` account key when both
  /// credentials/sign-in marker and `user_id` are present.
  public func currentAuthenticatedAccount() -> OutpostDriveAccountKey? {
    let marker = authStore.getSignInMarker()
    let instanceUrl: String?
    if case .ok(let record) = authStore.readCredentials() {
      instanceUrl = record.instanceUrl
    } else if marker.signedIn {
      instanceUrl = marker.instanceUrl
    } else {
      instanceUrl = nil
    }
    guard let inst = instanceUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
          !inst.isEmpty,
          let uid = marker.userId?.trimmingCharacters(in: .whitespacesAndNewlines),
          !uid.isEmpty else {
      return nil
    }
    return OutpostDriveAccountKey(instanceUrl: inst, userId: uid)
  }

  public func send(
    method: String,
    apiPath: String,
    queryItems: [URLQueryItem] = [],
    headers: [String: String] = [:],
    body: Data? = nil
  ) async throws -> (response: FileProviderHttpResponse, instanceUrl: String) {
    try await executeWithAuthRetry { client, context in
      let url = try self.buildURL(instanceUrl: context.instanceUrl, apiPath: apiPath, queryItems: queryItems)
      var reqHeaders = headers
      reqHeaders["Authorization"] = "Bearer \(context.accessToken)"
      reqHeaders["Accept"] = reqHeaders["Accept"] ?? "application/json"
      reqHeaders[OutpostClientProfile.drive.protocolHeaderName] = String(self.protocolRevision)
      let req = FileProviderHttpRequest(method: method, url: url, headers: reqHeaders, body: body)
      return try client.send(req)
    }
  }

  public func uploadFile(
    apiPath: String,
    queryItems: [URLQueryItem] = [],
    headers: [String: String] = [:],
    fileURL: URL
  ) async throws -> (response: FileProviderHttpResponse, instanceUrl: String) {
    try await executeWithAuthRetry { client, context in
      let url = try self.buildURL(instanceUrl: context.instanceUrl, apiPath: apiPath, queryItems: queryItems)
      var reqHeaders = headers
      reqHeaders["Authorization"] = "Bearer \(context.accessToken)"
      reqHeaders["Accept"] = reqHeaders["Accept"] ?? "application/json"
      reqHeaders["Content-Type"] = reqHeaders["Content-Type"] ?? "application/octet-stream"
      reqHeaders[OutpostClientProfile.drive.protocolHeaderName] = String(self.protocolRevision)
      let req = FileProviderHttpRequest(method: "POST", url: url, headers: reqHeaders, body: nil)
      return try client.uploadFile(req, fileURL: fileURL)
    }
  }

  public func uploadFileViaTus(
    sourceURL: URL,
    fileName: String,
    parentId: String?,
    collision: String?,
    ifMatch: String?,
    idempotencyKey: String?,
    chunkSizeBytes: Int = StreamingTusUploadRequest.defaultChunkSizeBytes,
    progress: Progress? = nil
  ) async throws -> StreamingTusUploadResult {
    let context = try await acquireContext()
    let factory = try makeSessionFactory()
    let tokenProvider = AuthStoreTusTokenProvider(
      authStore: authStore,
      protocolRevision: protocolRevision,
      clock: clock
    )
    let uploader = StreamingTusUploader(tokenProvider: tokenProvider, sessionFactory: factory)
    let request = StreamingTusUploadRequest(
      instanceUrl: context.instanceUrl,
      sourceURL: sourceURL,
      fileName: fileName,
      parentId: parentId,
      collision: collision,
      ifMatch: ifMatch,
      idempotencyKey: idempotencyKey,
      chunkSizeBytes: chunkSizeBytes,
      additionalHeaders: [
        OutpostClientProfile.drive.protocolHeaderName: String(protocolRevision),
      ]
    )

    let result: StreamingTusUploadResult = try await withCheckedThrowingContinuation { continuation in
      ioQueue.async {
        do {
          let result = try uploader.upload(request, progress: progress)
          continuation.resume(returning: result)
        } catch let tusErr as StreamingTusUploadError {
          continuation.resume(throwing: self.mapTusError(tusErr))
        } catch {
          continuation.resume(throwing: DriveAPIError.networkError(error.localizedDescription))
        }
      }
    }
    await resolveCompatibilityAfterHealthyResponse()
    return result
  }

  /// Parses an RFC 7807 Problem JSON response or generic error payload into a typed `DriveAPIError`.
  public func mapErrorResponse(_ response: FileProviderHttpResponse) -> DriveAPIError {
    let obj = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
    let code = (obj?["code"] as? String) ?? (obj?["error"] as? String)
    let message = (obj?["detail"] as? String)
      ?? (obj?["message"] as? String)
      ?? (obj?["error_description"] as? String)
      ?? (obj?["title"] as? String)
      ?? ""

    if response.statusCode == 426 || code == "app_too_old" {
      let minRev = Self.intValue(obj?["min_drive_protocol_revision"])
      recordAppTooOld(minRevision: minRev, message: message.isEmpty ? nil : message)
      return .appTooOld(minProtocolRevision: minRev, message: message.isEmpty ? nil : message)
    }
    if response.statusCode == 401 {
      return .unauthenticated
    }
    if response.statusCode == 412 || code == "version_conflict" {
      let currentETag = (obj?["current_etag"] as? String)
        ?? (obj?["etag"] as? String)
        ?? response.headerValue("ETag")
      return .versionConflict(
        currentETag: FileProviderItemMetadata.normalizedStrongETag(currentETag),
        message: message.isEmpty ? nil : message
      )
    }
    if response.statusCode == 409 && code == "already_exists" {
      let existingName = obj?["existing_name"] as? String
      return .filenameCollision(existingName: existingName, message: message.isEmpty ? nil : message)
    }
    if response.statusCode == 403 && code == "sharing_paused" {
      return .sharingPaused(message: message.isEmpty ? "Share Links are currently paused on this Instance." : message)
    }
    if response.statusCode == 404 {
      return .notFound(message: message.isEmpty ? "Requested resource was not found." : message)
    }
    return .httpError(
      statusCode: response.statusCode,
      code: code,
      message: message.isEmpty ? "HTTP \(response.statusCode)" : message
    )
  }

  // MARK: - Private

  private func executeWithAuthRetry(
    _ operation: @escaping @Sendable (FileProviderHttpClient, FileProviderAuthHelper.AuthenticatedContext) throws -> FileProviderHttpResponse
  ) async throws -> (response: FileProviderHttpResponse, instanceUrl: String) {
    let client = try makeHttpClient()
    let initialContext = try await acquireContext()

    let firstResponse: FileProviderHttpResponse = try await withCheckedThrowingContinuation { continuation in
      ioQueue.async {
        do {
          let resp = try operation(client, initialContext)
          continuation.resume(returning: resp)
        } catch let apiErr as DriveAPIError {
          continuation.resume(throwing: apiErr)
        } catch {
          continuation.resume(throwing: DriveAPIError.networkError(error.localizedDescription))
        }
      }
    }

    if firstResponse.statusCode != 401 {
      if firstResponse.statusCode == 426 {
        throw mapErrorResponse(firstResponse)
      }
      if (200...399).contains(firstResponse.statusCode) {
        await resolveCompatibilityAfterHealthyResponse()
      }
      return (firstResponse, initialContext.instanceUrl)
    }

    // Retry ONCE after a forced token refresh on 401.
    let refreshedContext = try await refreshAfterUnauthorized(
      staleAccessToken: initialContext.accessToken,
      instanceUrl: initialContext.instanceUrl,
      userId: initialContext.userId
    )
    let retryResponse: FileProviderHttpResponse = try await withCheckedThrowingContinuation { continuation in
      ioQueue.async {
        do {
          let resp = try operation(client, refreshedContext)
          continuation.resume(returning: resp)
        } catch let apiErr as DriveAPIError {
          continuation.resume(throwing: apiErr)
        } catch {
          continuation.resume(throwing: DriveAPIError.networkError(error.localizedDescription))
        }
      }
    }
    if retryResponse.statusCode == 426 {
      throw mapErrorResponse(retryResponse)
    }
    if (200...399).contains(retryResponse.statusCode) {
      await resolveCompatibilityAfterHealthyResponse()
    }
    return (retryResponse, refreshedContext.instanceUrl)
  }

  private func acquireContext() async throws -> FileProviderAuthHelper.AuthenticatedContext {
    let now = clock()
    return try await withCheckedThrowingContinuation { continuation in
      ioQueue.async {
        let outcome = FileProviderAuthHelper.acquireAccessToken(
          authStore: self.authStore,
          now: now,
          protocolRevision: self.protocolRevision
        )
        switch outcome {
        case .ready(let ctx):
          continuation.resume(returning: ctx)
        case .unauthenticated:
          continuation.resume(throwing: DriveAPIError.unauthenticated)
        case .revoked(let action):
          continuation.resume(throwing: DriveAPIError.revoked(action: action))
        case .appTooOld(let minRev, _):
          self.recordAppTooOld(minRevision: minRev, message: nil)
          continuation.resume(throwing: DriveAPIError.appTooOld(minProtocolRevision: minRev, message: nil))
        case .configurationError(let msg):
          continuation.resume(throwing: DriveAPIError.configurationError(msg))
        case .transientFailure(let msg):
          continuation.resume(throwing: DriveAPIError.networkError(msg))
        }
      }
    }
  }

  private func refreshAfterUnauthorized(
    staleAccessToken: String,
    instanceUrl: String,
    userId: String?
  ) async throws -> FileProviderAuthHelper.AuthenticatedContext {
    try await withCheckedThrowingContinuation { continuation in
      ioQueue.async {
        let outcome = FileProviderAuthHelper.refreshAfterUnauthorized(
          authStore: self.authStore,
          staleAccessToken: staleAccessToken,
          fallbackInstanceUrl: instanceUrl,
          userId: userId,
          protocolRevision: self.protocolRevision
        )
        switch outcome {
        case .ready(let ctx):
          continuation.resume(returning: ctx)
        case .unauthenticated:
          continuation.resume(throwing: DriveAPIError.unauthenticated)
        case .revoked(let action):
          continuation.resume(throwing: DriveAPIError.revoked(action: action))
        case .appTooOld(let minRev, _):
          self.recordAppTooOld(minRevision: minRev, message: nil)
          continuation.resume(throwing: DriveAPIError.appTooOld(minProtocolRevision: minRev, message: nil))
        case .configurationError(let msg):
          continuation.resume(throwing: DriveAPIError.configurationError(msg))
        case .transientFailure(let msg):
          continuation.resume(throwing: DriveAPIError.networkError(msg))
        }
      }
    }
  }

  private func makeSessionFactory() throws -> OutpostURLSessionFactoring {
    if let override = sessionFactoryOverride {
      return override
    }
    do {
      return try customCAStore.makeSessionFactory()
    } catch {
      throw DriveAPIError.configurationError("Custom CA trust configuration could not be loaded: \(error.localizedDescription)")
    }
  }

  private func makeHttpClient() throws -> FileProviderHttpClient {
    if let override = httpClientOverride {
      return override
    }
    let factory = try makeSessionFactory()
    return URLSessionFileProviderHttpClient(mode: .drive, sessionFactory: factory)
  }

  private func buildURL(
    instanceUrl: String,
    apiPath: String,
    queryItems: [URLQueryItem]
  ) throws -> URL {
    let base = try DriveOAuthService.resolveEndpointURL(instanceUrl: instanceUrl, path: apiPath)
    guard !queryItems.isEmpty else { return base }
    guard var components = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
      throw DriveAPIError.invalidInstanceURL(instanceUrl)
    }
    components.queryItems = queryItems
    // `URLComponents` leaves literal `+` unencoded in query values, which Go's
    // `url.QueryUnescape` decodes as a space. Encode `+` explicitly as `%2B`.
    if let encoded = components.percentEncodedQuery {
      components.percentEncodedQuery = encoded.replacingOccurrences(of: "+", with: "%2B")
    }
    guard let finalURL = components.url else {
      throw DriveAPIError.invalidInstanceURL(instanceUrl)
    }
    return finalURL
  }

  private func mapTusError(_ error: StreamingTusUploadError) -> DriveAPIError {
    switch error {
    case .unauthenticated:
      return .unauthenticated
    case .versionConflict(let etag):
      return .versionConflict(currentETag: etag, message: error.localizedDescription)
    case .appTooOld(let message):
      recordAppTooOld(minRevision: nil, message: message)
      return .appTooOld(minProtocolRevision: nil, message: message)
    case .httpError(let info, _):
      let status = info.httpStatus ?? 0
      if status == 409 && info.code == "already_exists" {
        return .filenameCollision(existingName: nil, message: info.message)
      }
      if status == 412 {
        return .versionConflict(currentETag: nil, message: info.message)
      }
      if status == 404 {
        return .notFound(message: info.message)
      }
      return .httpError(statusCode: status, code: info.code, message: info.message)
    case .invalidInstanceURL(let url):
      return .invalidInstanceURL(url)
    default:
      return .networkError(error.localizedDescription)
    }
  }

  private func recordAppTooOld(minRevision: Int?, message: String?) {
    let now = OutpostISO8601.format(clock())
    try? controlStateStore.setCompatibility(
      DriveCompatibilityState(
        status: .appTooOld,
        clientProtocolRevision: protocolRevision,
        serverMinProtocolRevision: minRevision,
        serverWarnProtocolRevision: nil,
        message: message,
        recordedAt: now
      ),
      now: now
    )
  }

  private func resolveCompatibilityAfterHealthyResponse() async {
    let now = OutpostISO8601.format(clock())
    let cleared = (try? controlStateStore.resolveCompatibilityIfNeeded(
      protocolRevision: protocolRevision,
      now: now
    )) ?? false
    if cleared, let domainController {
      try? await domainController.signalErrorResolved(NSFileProviderError(.cannotSynchronize))
      if !controlStateStore.isPaused() && !controlStateStore.isLocked() {
        try? await domainController.signalWorkingSet()
      }
    }
  }

  private static func intValue(_ any: Any?) -> Int? {
    if let i = any as? Int { return i }
    if let n = any as? NSNumber { return n.intValue }
    if let s = any as? String { return Int(s) }
    return nil
  }
}

private final class AuthStoreTusTokenProvider: StreamingTusTokenProvider, @unchecked Sendable {
  let authStore: OutpostAuthStoreCore
  let protocolRevision: Int
  let clock: @Sendable () -> Date

  init(authStore: OutpostAuthStoreCore, protocolRevision: Int, clock: @escaping @Sendable () -> Date) {
    self.authStore = authStore
    self.protocolRevision = protocolRevision
    self.clock = clock
  }

  func accessToken(forceRefresh: Bool, staleAccessToken: String?) throws -> String? {
    let outcome: FileProviderAuthHelper.TokenOutcome
    if forceRefresh, let stale = staleAccessToken {
      let marker = authStore.getSignInMarker()
      let fallbackUrl: String
      if case .ok(let rec) = authStore.readCredentials() {
        fallbackUrl = rec.instanceUrl
      } else {
        fallbackUrl = marker.instanceUrl ?? ""
      }
      outcome = FileProviderAuthHelper.refreshAfterUnauthorized(
        authStore: authStore,
        staleAccessToken: stale,
        fallbackInstanceUrl: fallbackUrl,
        userId: marker.userId,
        protocolRevision: protocolRevision
      )
    } else {
      outcome = FileProviderAuthHelper.acquireAccessToken(
        authStore: authStore,
        now: clock(),
        protocolRevision: protocolRevision
      )
    }
    switch outcome {
    case .ready(let ctx):
      return ctx.accessToken
    case .unauthenticated, .revoked:
      return nil
    case .appTooOld(let minRev, _):
      throw DriveAPIError.appTooOld(minProtocolRevision: minRev, message: nil)
    case .configurationError(let msg), .transientFailure(let msg):
      throw DriveAPIError.networkError(msg)
    }
  }
}
