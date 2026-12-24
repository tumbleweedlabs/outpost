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
  case conflict(currentETag: String?)
  case unauthenticated
  case offline(String)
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
      return .conflict(currentETag: currentETag)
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
      let quotaCodes: Set<String> = [
        "insufficient_quota",
        "quota_exceeded",
        "storage_quota_exceeded",
        "insufficient_storage",
      ]
      if info.httpStatus == 409 {
        if info.code == "already_exists" || info.code == "name_conflict" || info.code == "version_conflict" {
          return .conflict(currentETag: nil)
        }
        if info.code == "upload_offset_mismatch" || info.code == "storage_job_conflict" {
          return .offline(info.message)
        }
        throw FileProviderError.cannotSynchronize(reason: info.message, conflictId: nil)
      }
      if info.httpStatus == 401 {
        return .unauthenticated
      }
      if info.httpStatus == 403 {
        if info.code == "storage_read_only" {
          throw FileProviderError.readOnlyServer
        }
        if quotaCodes.contains(info.code) {
          throw FileProviderError.insufficientQuota(info.message)
        }
        throw FileProviderError.cannotSynchronize(reason: info.message, conflictId: nil)
      }
      if info.httpStatus == 404 || info.httpStatus == 410 {
        throw FileProviderError.noSuchItem("")
      }
      if info.httpStatus == 422 {
        if info.code == "invalid_name" {
          throw FileProviderError.invalidName(info.message)
        }
        throw FileProviderError.cannotSynchronize(reason: info.message, conflictId: nil)
      }
      if info.httpStatus == 426 || info.code == "app_too_old" {
        throw FileProviderError.appTooOld(minProtocolRevision: nil, serverVersion: nil, message: info.message)
      }
      if info.httpStatus == 507 || quotaCodes.contains(info.code) {
        throw FileProviderError.insufficientQuota(info.message)
      }
      if info.httpStatus == 413 {
        if info.code == "body_too_large" {
          throw FileProviderError.cannotSynchronize(reason: info.message, conflictId: nil)
        }
        throw FileProviderError.insufficientQuota(info.message)
      }
      if let status = info.httpStatus, status >= 500 || status == 408 || status == 429 {
        return .offline(info.message)
      }
      if let status = info.httpStatus, (400...499).contains(status) {
        throw FileProviderError.cannotSynchronize(reason: info.message, conflictId: nil)
      }
      throw FileProviderError.httpError(
        statusCode: info.httpStatus ?? 500,
        code: info.code,
        message: info.message
      )
    } catch StreamingTusUploadError.appTooOld(let message) {
      throw FileProviderError.appTooOld(minProtocolRevision: nil, serverVersion: nil, message: message)
    }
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
  private var handlers: [String: (FileProviderTusUploadOutcome) -> Void] = [:]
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
    handler: @escaping (FileProviderTusUploadOutcome) -> Void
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
    guard let outcome = Self.outcome(forTransferId: transferId, state: state, body: body) else {
      return
    }
    lock.lock()
    let handler = handlers.removeValue(forKey: transferId)
    lock.unlock()
    handler?(outcome)
  }

  public func executeUpload(
    transferId: String,
    timeoutSeconds: TimeInterval,
    start: () throws -> Void
  ) throws -> FileProviderTusUploadOutcome {
    let semaphore = DispatchSemaphore(value: 0)
    let stateLock = NSLock()
    var outcome: FileProviderTusUploadOutcome?
    var signalled = false

    let finish: (FileProviderTusUploadOutcome) -> Void = { resolved in
      stateLock.lock()
      let shouldSignal = !signalled
      if shouldSignal {
        signalled = true
        outcome = resolved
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
    let resolved = outcome
    stateLock.unlock()
    return resolved ?? .scheduled(transferId: transferId)
  }

  private static func outcome(
    forTransferId transferId: String,
    state: String,
    body: [String: Any]
  ) -> FileProviderTusUploadOutcome? {
    if state == "completed" {
      let result = body["result"] as? [String: Any]
      let itemId = (result?["itemId"] as? String) ?? ""
      let etag = result?["etag"] as? String
      if !itemId.isEmpty {
        return .completed(itemId: itemId, etag: etag)
      }
      return .scheduled(transferId: transferId)
    }
    if state == "failed" {
      let errorInfo = body["error"] as? [String: Any]
      let code = (errorInfo?["code"] as? String) ?? ""
      let status = errorInfo?["httpStatus"] as? Int
      let message = (errorInfo?["message"] as? String) ?? "Upload failed."
      if status == 412 || code == "version_conflict" {
        return .conflict(currentETag: nil)
      }
      if status == 401 || code == "unauthenticated" || code == "refresh_rejected" {
        return .unauthenticated
      }
      return .offline(message)
    }
    if state == "cancelled" {
      return .unauthenticated
    }
    return nil
  }
}
