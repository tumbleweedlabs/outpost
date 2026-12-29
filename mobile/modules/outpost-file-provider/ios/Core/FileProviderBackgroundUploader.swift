import Foundation

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

#if canImport(OutpostTusCore)
import OutpostTusCore
#elseif canImport(OutpostTus)
import OutpostTus
#endif

/// Parameters for large (`>5 MiB`) or background `tus` uploads initiated by
/// `OutpostFileProvider`, bridged onto `OutpostTransferManager.forExtension(process: .fileProvider)`.
public struct FileProviderTusUploadRequest: Equatable, Sendable {
  public static let defaultChunkSizeBytes = 4 * 1024 * 1024

  public let transferId: String
  public let instanceUrl: String
  public let sourceURL: URL
  public let fileName: String
  public let parentId: String?
  public let byteSize: Int64
  public let chunkSizeBytes: Int
  public let collision: String?
  public let ifMatch: String?
  public let idempotencyKey: String
  public let requiresUnmeteredNetwork: Bool
  public let protocolRevision: Int
  public let ownerProcess: TransferProcess

  public init(
    transferId: String,
    instanceUrl: String,
    sourceURL: URL,
    fileName: String,
    parentId: String?,
    byteSize: Int64,
    chunkSizeBytes: Int = FileProviderTusUploadRequest.defaultChunkSizeBytes,
    collision: String?,
    ifMatch: String?,
    idempotencyKey: String,
    requiresUnmeteredNetwork: Bool = false,
    protocolRevision: Int = FileProviderConstants.defaultProtocolRevision,
    ownerProcess: TransferProcess = .fileProvider
  ) {
    self.transferId = transferId
    self.instanceUrl = instanceUrl
    self.sourceURL = sourceURL
    self.fileName = fileName
    self.parentId = parentId
    self.byteSize = byteSize
    self.chunkSizeBytes = chunkSizeBytes
    self.collision = collision
    self.ifMatch = ifMatch
    self.idempotencyKey = idempotencyKey
    self.requiresUnmeteredNetwork = requiresUnmeteredNetwork
    self.protocolRevision = protocolRevision
    self.ownerProcess = ownerProcess
  }
}

public enum FileProviderTusUploadOutcome: Equatable, Sendable {
  case completed(itemId: String, etag: String?)
  case scheduled(transferId: String)
  case versionConflict(currentETag: String?)
  case nameCollision(currentETag: String?)
  case storageJobConflict(String)
  case unauthenticated
  case offline(String)

  public static var nameCollision: FileProviderTusUploadOutcome {
    .nameCollision(currentETag: nil)
  }
}

public protocol FileProviderBackgroundUploader: Sendable {
  func uploadViaTus(_ request: FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome
  func uploadViaTus(_ request: FileProviderTusUploadRequest, progress: Progress?) throws -> FileProviderTusUploadOutcome
}

public extension FileProviderBackgroundUploader {
  func uploadViaTus(_ request: FileProviderTusUploadRequest, progress: Progress?) throws -> FileProviderTusUploadOutcome {
    try uploadViaTus(request)
  }
}

/// Bridges `OutpostAuthStoreCore` onto `StreamingTusTokenProvider` so pure-Swift streaming
/// `tus` uploads acquire and refresh Bearer tokens without `TUSKit` or iOS background sessions,
/// strictly bound to the upload's Instance origin and user account so a mid-upload account
/// switch can never leak a new account's Bearer token to the previous server.
public final class AuthStoreStreamingTusTokenProvider: StreamingTusTokenProvider, @unchecked Sendable {
  private let authStore: OutpostAuthStoreCore
  private let expectedOrigin: String?
  private let expectedUserId: String?
  private let clock: @Sendable () -> Date
  private let lock = NSLock()
  private var boundOrigin: String?
  private var boundUserId: String?

  public init(
    authStore: OutpostAuthStoreCore,
    expectedInstanceUrl: String? = nil,
    expectedUserId: String? = nil,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.authStore = authStore
    self.expectedOrigin = expectedInstanceUrl.flatMap(TransferHTTP.normalizeOrigin)
    let cleanUser = expectedUserId?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.expectedUserId = (cleanUser?.isEmpty == false) ? cleanUser : nil
    self.clock = clock
  }

  public func accessToken(forceRefresh: Bool, staleAccessToken: String?) throws -> String? {
    try accessToken(forInstanceUrl: expectedOrigin ?? "", forceRefresh: forceRefresh, staleAccessToken: staleAccessToken)
  }

  public func accessToken(
    forInstanceUrl instanceUrl: String,
    forceRefresh: Bool,
    staleAccessToken: String?
  ) throws -> String? {
    let requestedOrigin = TransferHTTP.normalizeOrigin(instanceUrl)
    if let expectedOrigin, let requestedOrigin, expectedOrigin != requestedOrigin {
      return nil
    }

    let marker = authStore.getSignInMarker()
    guard marker.signedIn,
          let markerUrl = marker.instanceUrl,
          let markerOrigin = TransferHTTP.normalizeOrigin(markerUrl) else {
      return nil
    }
    let markerUser = marker.userId?.trimmingCharacters(in: .whitespacesAndNewlines)

    // Verify marker matches requested origin, explicit expected bindings, and any
    // previously bound account for this upload instance.
    if let requestedOrigin, markerOrigin != requestedOrigin {
      return nil
    }
    if let expectedOrigin, markerOrigin != expectedOrigin {
      return nil
    }
    if let expectedUserId, markerUser != expectedUserId {
      return nil
    }

    lock.lock()
    if let boundOrigin, boundOrigin != markerOrigin {
      lock.unlock()
      return nil
    }
    if let boundUserId, boundUserId != markerUser {
      lock.unlock()
      return nil
    }
    let previousBoundOrigin = boundOrigin
    let previousBoundUser = boundUserId
    lock.unlock()

    let outcome: FileProviderAuthHelper.TokenOutcome
    if forceRefresh {
      outcome = FileProviderAuthHelper.refreshAfterUnauthorized(
        authStore: authStore,
        staleAccessToken: staleAccessToken ?? "",
        fallbackInstanceUrl: markerUrl,
        userId: marker.userId
      )
    } else {
      outcome = FileProviderAuthHelper.acquireAccessToken(authStore: authStore, now: clock())
    }

    switch outcome {
    case .ready(let context):
      guard let contextOrigin = TransferHTTP.normalizeOrigin(context.instanceUrl) else {
        return nil
      }
      if let requestedOrigin, contextOrigin != requestedOrigin {
        return nil
      }
      if let expectedOrigin, contextOrigin != expectedOrigin {
        return nil
      }
      let contextUser = context.userId?.trimmingCharacters(in: .whitespacesAndNewlines)
      if let expectedUserId, contextUser != expectedUserId {
        return nil
      }
      if let previousBoundOrigin, previousBoundOrigin != contextOrigin {
        return nil
      }
      if let previousBoundUser, previousBoundUser != contextUser {
        return nil
      }
      lock.lock()
      if boundOrigin == nil {
        boundOrigin = contextOrigin
      }
      if boundUserId == nil, let contextUser, !contextUser.isEmpty {
        boundUserId = contextUser
      }
      lock.unlock()
      return context.accessToken
    case .unauthenticated, .revoked:
      return nil
    case .appTooOld:
      throw StreamingTusUploadError.appTooOld(message: "Outpost app version requires an update.")
    case .configurationError(let message):
      throw FileProviderError.configurationError(message)
    case .transientFailure(let message):
      throw FileProviderError.serverUnreachable(message)
    }
  }
}

/// Dependency-free pure-Swift `FileProviderBackgroundUploader` backed by `StreamingTusUploader`
/// (zero `TUSKit`, zero iOS background `URLSession`, unified custom PEM CA trust, live `Progress`,
/// and cooperative cancellation).
public final class StreamingTusFileProviderUploader: FileProviderBackgroundUploader, @unchecked Sendable {
  private let uploader: StreamingTusUploader
  public let protocolHeaderName: String
  public let sessionFactory: OutpostURLSessionFactoring

  public init(
    tokenProvider: StreamingTusTokenProvider,
    protocolHeaderName: String = "X-Outpost-Drive-Protocol",
    sessionFactory: OutpostURLSessionFactoring = OutpostURLSessionFactory(),
    idleTimeoutSeconds: TimeInterval = StreamingTusUploader.defaultIdleTimeoutSeconds
  ) {
    self.uploader = StreamingTusUploader(
      tokenProvider: tokenProvider,
      sessionFactory: sessionFactory,
      idleTimeoutSeconds: idleTimeoutSeconds
    )
    self.protocolHeaderName = protocolHeaderName
    self.sessionFactory = sessionFactory
  }

  public func uploadViaTus(_ request: FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome {
    try uploadViaTus(request, progress: nil)
  }

  public func uploadViaTus(
    _ request: FileProviderTusUploadRequest,
    progress: Progress?
  ) throws -> FileProviderTusUploadOutcome {
    let streamingRequest = StreamingTusUploadRequest(
      instanceUrl: request.instanceUrl,
      sourceURL: request.sourceURL,
      fileName: request.fileName,
      parentId: request.parentId,
      collision: request.collision,
      ifMatch: request.ifMatch,
      idempotencyKey: request.idempotencyKey,
      chunkSizeBytes: request.chunkSizeBytes,
      additionalHeaders: [protocolHeaderName: String(request.protocolRevision)]
    )

    do {
      let result = try uploader.upload(streamingRequest, progress: progress)
      return .completed(itemId: result.itemId, etag: result.etag)
    } catch StreamingTusUploadError.versionConflict(let currentETag) {
      return .versionConflict(currentETag: currentETag)
    } catch StreamingTusUploadError.unauthenticated {
      return .unauthenticated
    } catch StreamingTusUploadError.cancelled {
      throw URLError(.cancelled)
    } catch StreamingTusUploadError.tlsError(let message) {
      throw URLError(.serverCertificateUntrusted, userInfo: [NSLocalizedDescriptionKey: message])
    } catch StreamingTusUploadError.networkError(let message, _) {
      return .offline(message)
    } catch StreamingTusUploadError.invalidInstanceURL(let url) {
      throw FileProviderError.invalidOperation("Invalid Outpost Instance URL: \(url)")
    } catch StreamingTusUploadError.invalidUploadLocation(let loc) {
      throw FileProviderError.invalidOperation("Refused cross-origin tus upload Location: \(loc)")
    } catch StreamingTusUploadError.unreadableSourceFile(let message) {
      throw FileProviderError.localIOError(message)
    } catch StreamingTusUploadError.sourceFileChanged(let message) {
      throw FileProviderError.localIOError(message)
    } catch StreamingTusUploadError.invalidServerResponse(let message, _) {
      throw FileProviderError.httpError(statusCode: 502, code: "malformed_response", message: message)
    } catch StreamingTusUploadError.httpError(let info, _) {
      return try Self.mapTusHTTPFailure(
        status: info.httpStatus,
        code: info.code,
        message: info.message,
        currentETag: info.etag,
        defaultUnmappedToOffline: false
      )
    } catch StreamingTusUploadError.appTooOld(let message) {
      throw FileProviderError.appTooOld(minProtocolRevision: nil, serverVersion: nil, message: message)
    }
  }

  /// Canonical HTTP failure mapper shared by `StreamingTusFileProviderUploader` and
  /// `FileProviderTusEventDispatcher` so both pure-Swift streaming uploads and iOS
  /// background `tus` uploads classify conflicts, busy storage jobs, auth failures,
  /// retryable transport errors, and permanent HTTP failures identically.
  static func mapTusHTTPFailure(
    status: Int?,
    code: String,
    message: String,
    currentETag: String? = nil,
    defaultUnmappedToOffline: Bool = false
  ) throws -> FileProviderTusUploadOutcome {
    let quotaCodes: Set<String> = [
      "insufficient_quota",
      "quota_exceeded",
      "storage_quota_exceeded",
      "insufficient_storage",
    ]
    if status == 401 || code == "unauthenticated" || code == "unauthorized" || code == "refresh_rejected" {
      return .unauthenticated
    }
    if code == "version_conflict" {
      return .versionConflict(currentETag: currentETag)
    }
    if status == 409 {
      if code == "already_exists" || code == "name_conflict" {
        return .nameCollision(currentETag: currentETag)
      }
      if code == "storage_job_conflict" {
        return .storageJobConflict(message)
      }
      if code == "upload_offset_mismatch" {
        return .offline(message)
      }
      throw FileProviderError.cannotSynchronize(reason: message, conflictId: nil)
    }
    if status == nil {
      if code == "already_exists" || code == "name_conflict" {
        return .nameCollision(currentETag: currentETag)
      }
      if code == "storage_job_conflict" {
        return .storageJobConflict(message)
      }
      if code == "upload_offset_mismatch" {
        return .offline(message)
      }
    }
    if status == 403 {
      if code == "storage_read_only" {
        throw FileProviderError.readOnlyServer
      }
      if quotaCodes.contains(code) {
        throw FileProviderError.insufficientQuota(message)
      }
      throw FileProviderError.cannotSynchronize(reason: message, conflictId: nil)
    }
    if status == 404 || status == 410 {
      throw FileProviderError.noSuchItem("")
    }
    if status == 422 {
      if code == "invalid_name" {
        throw FileProviderError.invalidName(message)
      }
      throw FileProviderError.cannotSynchronize(reason: message, conflictId: nil)
    }
    if status == 426 || code == "app_too_old" {
      throw FileProviderError.appTooOld(minProtocolRevision: nil, serverVersion: nil, message: message)
    }
    if status == 507 || quotaCodes.contains(code) {
      throw FileProviderError.insufficientQuota(message)
    }
    if status == 413 {
      if code == "body_too_large" || code == "upload_length_exceeded" {
        throw FileProviderError.cannotSynchronize(reason: message, conflictId: nil)
      }
      throw FileProviderError.insufficientQuota(message)
    }
    if let status, status >= 500 || status == 408 || status == 429 {
      return .offline(message)
    }
    if let status, (400...499).contains(status) {
      throw FileProviderError.cannotSynchronize(reason: message, conflictId: nil)
    }
    if defaultUnmappedToOffline {
      return .offline(message)
    }
    throw FileProviderError.httpError(
      statusCode: status ?? 500,
      code: code,
      message: message
    )
  }
}

public final class UnavailableFileProviderUploader: FileProviderBackgroundUploader, @unchecked Sendable {
  public init() {}

  public func uploadViaTus(_ request: FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome {
    throw FileProviderError.serverUnreachable("Background tus uploader is unavailable.")
  }
}

/// Thread-safe event multiplexer shared by concurrent `OutpostTusFileProviderUploader`
/// transfers on `FileProviderExtension`'s concurrent worker queue.
///
/// A single permanent `eventSink` on `OutpostTransferManager` routes every transfer
/// state-change event through `handleEvent(eventName:body:)`, dispatching solely to
/// the matching `transferId` handler without overwriting or clearing sibling uploads.
public final class FileProviderTusEventDispatcher: @unchecked Sendable {
  public static let defaultStateChangeEventName = "onTransferStateChange"

  private let lock = NSLock()
  private var handlers: [String: (Result<FileProviderTusUploadOutcome, Error>) -> Void] = [:]
  private let stateChangeEventName: String

  public init(stateChangeEventName: String = FileProviderTusEventDispatcher.defaultStateChangeEventName) {
    self.stateChangeEventName = stateChangeEventName
  }

  public var activeHandlerCount: Int {
    lock.lock()
    defer { lock.unlock() }
    return handlers.count
  }

  public func register(
    transferId: String,
    handler: @escaping (Result<FileProviderTusUploadOutcome, Error>) -> Void
  ) {
    lock.lock()
    handlers[transferId] = handler
    lock.unlock()
  }

  public func unregister(transferId: String) {
    lock.lock()
    handlers.removeValue(forKey: transferId)
    lock.unlock()
  }

  public func handleEvent(eventName: String, body: [String: Any]) {
    guard eventName == stateChangeEventName,
          let transferId = body["transferId"] as? String,
          let state = body["state"] as? String else {
      return
    }
    guard let result = Self.result(forTransferId: transferId, state: state, body: body) else {
      return
    }
    lock.lock()
    let handler = handlers.removeValue(forKey: transferId)
    lock.unlock()
    handler?(result)
  }

  public func executeUpload(
    transferId: String,
    timeoutSeconds: TimeInterval,
    start: () throws -> Void
  ) throws -> FileProviderTusUploadOutcome {
    let semaphore = DispatchSemaphore(value: 0)
    let stateLock = NSLock()
    var resolvedResult: Result<FileProviderTusUploadOutcome, Error>?
    var signalled = false

    let finish: (Result<FileProviderTusUploadOutcome, Error>) -> Void = { resolved in
      stateLock.lock()
      let shouldSignal = !signalled
      if shouldSignal {
        signalled = true
        resolvedResult = resolved
      }
      stateLock.unlock()
      if shouldSignal {
        semaphore.signal()
      }
    }

    register(transferId: transferId, handler: finish)
    defer {
      unregister(transferId: transferId)
    }

    try start()
    _ = semaphore.wait(timeout: .now() + timeoutSeconds)

    stateLock.lock()
    let finalResult = resolvedResult
    stateLock.unlock()
    guard let finalResult else {
      return .scheduled(transferId: transferId)
    }
    return try finalResult.get()
  }

  private static func result(
    forTransferId transferId: String,
    state: String,
    body: [String: Any]
  ) -> Result<FileProviderTusUploadOutcome, Error>? {
    if state == "completed" {
      let result = body["result"] as? [String: Any]
      let itemId = (result?["itemId"] as? String) ?? ""
      let etag = result?["etag"] as? String
      if !itemId.isEmpty {
        return .success(.completed(itemId: itemId, etag: etag))
      }
      return .success(.scheduled(transferId: transferId))
    }
    if state == "failed" {
      let errorInfo = body["error"] as? [String: Any]
      let code = (errorInfo?["code"] as? String) ?? ""
      let status = errorInfo?["httpStatus"] as? Int
      let message = (errorInfo?["message"] as? String) ?? "Upload failed."
      let currentETag = (errorInfo?["etag"] as? String) ?? (errorInfo?["currentETag"] as? String)
      do {
        let outcome = try StreamingTusFileProviderUploader.mapTusHTTPFailure(
          status: status,
          code: code,
          message: message,
          currentETag: currentETag,
          defaultUnmappedToOffline: true
        )
        return .success(outcome)
      } catch {
        return .failure(error)
      }
    }
    if state == "cancelled" {
      return .success(.unauthenticated)
    }
    return nil
  }
}
