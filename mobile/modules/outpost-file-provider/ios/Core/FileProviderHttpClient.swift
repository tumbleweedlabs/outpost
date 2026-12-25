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

public struct FileProviderHttpRequest: Equatable, Sendable {
  public let method: String
  public let url: URL
  public let headers: [String: String]
  public let body: Data?

  public init(
    method: String,
    url: URL,
    headers: [String: String] = [:],
    body: Data? = nil
  ) {
    self.method = method
    self.url = url
    self.headers = headers
    self.body = body
  }
}

public struct FileProviderHttpResponse: Equatable, Sendable {
  public let statusCode: Int
  public let headers: [String: String]
  public let body: Data

  public init(
    statusCode: Int,
    headers: [String: String] = [:],
    body: Data = Data()
  ) {
    self.statusCode = statusCode
    self.headers = headers
    self.body = body
  }

  public func headerValue(_ name: String) -> String? {
    let target = name.lowercased()
    for (k, v) in headers {
      if k.lowercased() == target {
        return v
      }
    }
    return nil
  }
}

public struct FileProviderDownloadResponse: Equatable, Sendable {
  public let statusCode: Int
  public let headers: [String: String]
  public let fileURL: URL?
  public let errorBody: Data

  public init(
    statusCode: Int,
    headers: [String: String] = [:],
    fileURL: URL? = nil,
    errorBody: Data = Data()
  ) {
    self.statusCode = statusCode
    self.headers = headers
    self.fileURL = fileURL
    self.errorBody = errorBody
  }

  public func headerValue(_ name: String) -> String? {
    let target = name.lowercased()
    for (k, v) in headers {
      if k.lowercased() == target {
        return v
      }
    }
    return nil
  }
}

/// Streaming-first HTTP boundary for `OutpostFileProvider`:
/// - `send` handles small JSON API calls & thumbnails
/// - `downloadToFile` streams file bytes directly to disk without buffering full payloads in RAM
/// - `uploadFile` streams file bytes directly from disk without buffering full payloads in RAM
public protocol FileProviderHttpClient: Sendable {
  func send(_ request: FileProviderHttpRequest) throws -> FileProviderHttpResponse
  func downloadToFile(
    _ request: FileProviderHttpRequest,
    destinationURL: URL
  ) throws -> FileProviderDownloadResponse
  func uploadFile(
    _ request: FileProviderHttpRequest,
    fileURL: URL
  ) throws -> FileProviderHttpResponse
  func downloadToFile(
    _ request: FileProviderHttpRequest,
    destinationURL: URL,
    progress: Progress?
  ) throws -> FileProviderDownloadResponse
  func uploadFile(
    _ request: FileProviderHttpRequest,
    fileURL: URL,
    progress: Progress?
  ) throws -> FileProviderHttpResponse
}

public extension FileProviderHttpClient {
  func downloadToFile(
    _ request: FileProviderHttpRequest,
    destinationURL: URL,
    progress: Progress?
  ) throws -> FileProviderDownloadResponse {
    try downloadToFile(request, destinationURL: destinationURL)
  }

  func uploadFile(
    _ request: FileProviderHttpRequest,
    fileURL: URL,
    progress: Progress?
  ) throws -> FileProviderHttpResponse {
    try uploadFile(request, fileURL: fileURL)
  }
}

/// Transfer timeout & streaming profile for `URLSessionFileProviderHttpClient`.
public enum FileProviderTransferMode: String, Equatable, Sendable {
  /// iOS File Provider mode: preserves the existing 300-second total resource timeout cap.
  case mobile
  /// macOS Outpost Drive mode: uses idle `timeoutIntervalForRequest` timeouts with no
  /// 300-second total `timeoutIntervalForResource` cap so multi-GB transfers stream cleanly.
  case drive
}

private final class SyncResultBox<T>: @unchecked Sendable {
  var result: Result<T, Error>?
}

private final class StreamingTransferTaskState: @unchecked Sendable {
  enum Kind {
    case download(destinationURL: URL)
    case upload(expectedByteCount: Int64?)
  }

  let kind: Kind
  let progress: Progress?
  let semaphore = DispatchSemaphore(value: 0)
  let lock = NSLock()
  var tlsFailureError: Error?
  var downloadResult: Result<FileProviderDownloadResponse, Error>?
  var uploadResult: Result<FileProviderHttpResponse, Error>?
  var responseBody = Data()

  init(kind: Kind, progress: Progress?) {
    self.kind = kind
    self.progress = progress
  }
}

private final class StreamingTransferSessionDelegate: NSObject, URLSessionDownloadDelegate, URLSessionDataDelegate, URLSessionTaskDelegate, @unchecked Sendable {
  private static let maxErrorBodyBytes = 64 * 1024
  private static let maxUploadResponseBodyBytes = 4 * 1024 * 1024

  private let trustDelegate: OutpostTLSTrustSessionDelegate
  private let lock = NSLock()
  private var states: [Int: StreamingTransferTaskState] = [:]

  init(trustDelegate: OutpostTLSTrustSessionDelegate) {
    self.trustDelegate = trustDelegate
    super.init()
  }

  func register(_ state: StreamingTransferTaskState, for task: URLSessionTask) {
    lock.lock()
    states[task.taskIdentifier] = state
    lock.unlock()
  }

  private func state(for task: URLSessionTask) -> StreamingTransferTaskState? {
    lock.lock()
    defer { lock.unlock() }
    return states[task.taskIdentifier]
  }

  private func takeState(for task: URLSessionTask) -> StreamingTransferTaskState? {
    lock.lock()
    defer { lock.unlock() }
    return states.removeValue(forKey: task.taskIdentifier)
  }

  // Note: intentionally implement task-level challenge handler (NOT session-level) so
  // `URLSession` delivers the exact `URLSessionTask` and any custom-CA rejection attaches
  // `URLError.serverCertificateUntrusted` directly to that task instead of `URLError.cancelled`.
  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    let taskState = state(for: task)
    trustDelegate.handleChallenge(
      challenge,
      onTrustRejected: { error in
        guard let taskState else { return }
        taskState.lock.lock()
        taskState.tlsFailureError = error
        taskState.lock.unlock()
      },
      completionHandler: completionHandler
    )
  }

  func urlSession(
    _ session: URLSession,
    downloadTask: URLSessionDownloadTask,
    didWriteData bytesWritten: Int64,
    totalBytesWritten: Int64,
    totalBytesExpectedToWrite: Int64
  ) {
    guard let state = state(for: downloadTask), let progress = state.progress else { return }
    // Do not advance download progress for non-2xx error bodies (e.g. 401 before retry).
    if let http = downloadTask.response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
      return
    }
    if totalBytesExpectedToWrite > 0 {
      progress.totalUnitCount = totalBytesExpectedToWrite
      progress.completedUnitCount = min(totalBytesWritten, totalBytesExpectedToWrite)
    } else {
      if progress.totalUnitCount > 0 && totalBytesWritten > progress.totalUnitCount {
        progress.totalUnitCount = totalBytesWritten
      }
      progress.completedUnitCount = totalBytesWritten
    }
  }

  func urlSession(
    _ session: URLSession,
    downloadTask: URLSessionDownloadTask,
    didFinishDownloadingTo location: URL
  ) {
    guard let state = state(for: downloadTask),
          case .download(let destinationURL) = state.kind else {
      return
    }
    guard let http = downloadTask.response as? HTTPURLResponse else {
      state.lock.lock()
      state.downloadResult = .failure(URLError(.badServerResponse))
      state.lock.unlock()
      return
    }

    let headers = Self.extractHeaders(http)
    guard (200...299).contains(http.statusCode) else {
      let errorData = (try? Self.readBoundedData(from: location, maxBytes: Self.maxErrorBodyBytes)) ?? Data()
      state.lock.lock()
      state.downloadResult = .success(
        FileProviderDownloadResponse(
          statusCode: http.statusCode,
          headers: headers,
          fileURL: nil,
          errorBody: errorData
        )
      )
      state.lock.unlock()
      return
    }

    let fileManager = FileManager.default
    do {
      try fileManager.createDirectory(
        at: destinationURL.deletingLastPathComponent(),
        withIntermediateDirectories: true
      )
      if fileManager.fileExists(atPath: destinationURL.path) {
        try fileManager.removeItem(at: destinationURL)
      }
      try fileManager.moveItem(at: location, to: destinationURL)
      // URLSession may complete a fast download without firing a final didWriteData
      // at totalBytesExpectedToWrite; finalize Progress before signaling completion.
      if let progress = state.progress {
        let finalTotal: Int64
        if progress.totalUnitCount > 0 {
          finalTotal = progress.totalUnitCount
        } else if let size = (try? fileManager.attributesOfItem(atPath: destinationURL.path)[.size] as? NSNumber)?.int64Value, size > 0 {
          progress.totalUnitCount = size
          finalTotal = size
        } else {
          finalTotal = 0
        }
        if finalTotal > 0 && progress.completedUnitCount < finalTotal {
          progress.completedUnitCount = finalTotal
        }
      }
      state.lock.lock()
      state.downloadResult = .success(
        FileProviderDownloadResponse(
          statusCode: http.statusCode,
          headers: headers,
          fileURL: destinationURL,
          errorBody: Data()
        )
      )
      state.lock.unlock()
    } catch {
      state.lock.lock()
      state.downloadResult = .failure(error)
      state.lock.unlock()
    }
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didSendBodyData bytesSent: Int64,
    totalBytesSent: Int64,
    totalBytesExpectedToSend: Int64
  ) {
    guard let state = state(for: task), let progress = state.progress else { return }
    if totalBytesExpectedToSend > 0 {
      progress.totalUnitCount = totalBytesExpectedToSend
    }
    progress.completedUnitCount = totalBytesSent
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard let state = state(for: dataTask) else { return }
    state.lock.lock()
    let remaining = Self.maxUploadResponseBodyBytes - state.responseBody.count
    if remaining > 0 {
      state.responseBody.append(data.prefix(remaining))
    }
    state.lock.unlock()
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let state = takeState(for: task) else { return }
    defer { state.semaphore.signal() }

    state.lock.lock()
    defer { state.lock.unlock() }

    if let tlsErr = state.tlsFailureError {
      switch state.kind {
      case .download:
        state.downloadResult = .failure(tlsErr)
      case .upload:
        state.uploadResult = .failure(tlsErr)
      }
      return
    }

    if let error {
      switch state.kind {
      case .download:
        state.downloadResult = .failure(error)
      case .upload:
        state.uploadResult = .failure(error)
      }
      return
    }

    switch state.kind {
    case .download:
      if state.downloadResult == nil {
        if let http = task.response as? HTTPURLResponse {
          state.downloadResult = .success(
            FileProviderDownloadResponse(
              statusCode: http.statusCode,
              headers: Self.extractHeaders(http),
              fileURL: nil,
              errorBody: Data()
            )
          )
        } else {
          state.downloadResult = .failure(URLError(.badServerResponse))
        }
      }
    case .upload(let expectedByteCount):
      if let http = task.response as? HTTPURLResponse {
        let headers = Self.extractHeaders(http)
        let body = state.responseBody
        state.uploadResult = .success(
          FileProviderHttpResponse(
            statusCode: http.statusCode,
            headers: headers,
            body: body
          )
        )
        // URLSession is not guaranteed to deliver a final didSendBodyData callback
        // at totalBytesExpectedToSend before didCompleteWithError(nil) on fast
        // servers; finalize Progress outside state.lock before signaling completion.
        if (200...299).contains(http.statusCode), let progress = state.progress {
          state.lock.unlock()
          let finalTotal: Int64
          if progress.totalUnitCount > 0 {
            finalTotal = progress.totalUnitCount
          } else if let expectedByteCount, expectedByteCount > 0 {
            progress.totalUnitCount = expectedByteCount
            finalTotal = expectedByteCount
          } else if task.countOfBytesSent > 0 {
            progress.totalUnitCount = task.countOfBytesSent
            finalTotal = task.countOfBytesSent
          } else {
            finalTotal = 0
          }
          if finalTotal > 0 && progress.completedUnitCount < finalTotal {
            progress.completedUnitCount = finalTotal
          }
          state.lock.lock()
        }
      } else {
        state.uploadResult = .failure(URLError(.badServerResponse))
      }
    }
  }

  fileprivate static func extractHeaders(_ response: HTTPURLResponse) -> [String: String] {
    var result: [String: String] = [:]
    for (key, value) in response.allHeaderFields {
      if let k = key as? String {
        result[k] = String(describing: value)
      }
    }
    return result
  }

  fileprivate static func readBoundedData(from url: URL, maxBytes: Int) throws -> Data {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    return try handle.read(upToCount: maxBytes) ?? Data()
  }
}

/// Ephemeral `URLSession` HTTP client (no shared `URLCache`, no cookies, streaming file
/// tasks) engineered to stay well inside the iOS File Provider ~15–20 MB Jetsam memory cap,
/// with unified custom-CA TLS trust, live `Progress` forwarding, and cooperative task
/// cancellation in both `.mobile` and `.drive` modes.
public final class URLSessionFileProviderHttpClient: FileProviderHttpClient, @unchecked Sendable {
  public static let defaultRequestTimeoutSeconds: TimeInterval = 30.0
  public static let defaultTransferTimeoutSeconds: TimeInterval = 300.0
  public static let defaultDriveIdleTimeoutSeconds: TimeInterval = 60.0

  public let transferMode: FileProviderTransferMode
  public let sessionFactory: OutpostURLSessionFactoring

  private let apiSessionOptions: OutpostURLSessionOptions
  private let transferSessionOptions: OutpostURLSessionOptions
  private let sessionLock = NSLock()
  private var cachedTrustConfiguration: OutpostTLSTrustConfiguration
  private var apiSession: URLSession
  private var apiTrustDelegate: OutpostTLSTrustSessionDelegate
  private var transferSession: URLSession
  private var transferDelegate: StreamingTransferSessionDelegate

  public var transferSessionConfiguration: URLSessionConfiguration {
    activeTransferSession().0.configuration
  }

  public static func makeEphemeralConfiguration(
    requestTimeoutSeconds: TimeInterval,
    resourceTimeoutSeconds: TimeInterval
  ) -> URLSessionConfiguration {
    OutpostURLSessionFactory().makeConfiguration(
      options: OutpostURLSessionOptions(
        timeoutIntervalForRequest: requestTimeoutSeconds,
        timeoutIntervalForResource: resourceTimeoutSeconds
      )
    )
  }

  public init(
    mode: FileProviderTransferMode = .mobile,
    requestTimeoutSeconds: TimeInterval = URLSessionFileProviderHttpClient.defaultRequestTimeoutSeconds,
    transferTimeoutSeconds: TimeInterval = URLSessionFileProviderHttpClient.defaultTransferTimeoutSeconds,
    transferIdleTimeoutSeconds: TimeInterval = URLSessionFileProviderHttpClient.defaultDriveIdleTimeoutSeconds,
    sessionFactory: OutpostURLSessionFactoring = OutpostURLSessionFactory()
  ) {
    self.transferMode = mode
    self.sessionFactory = sessionFactory
    let apiOptions = OutpostURLSessionOptions(
      timeoutIntervalForRequest: requestTimeoutSeconds,
      timeoutIntervalForResource: max(requestTimeoutSeconds, 60.0)
    )
    let transferOptions: OutpostURLSessionOptions
    switch mode {
    case .mobile:
      transferOptions = OutpostURLSessionOptions(
        timeoutIntervalForRequest: requestTimeoutSeconds,
        timeoutIntervalForResource: transferTimeoutSeconds
      )
    case .drive:
      transferOptions = OutpostURLSessionOptions(
        timeoutIntervalForRequest: transferIdleTimeoutSeconds,
        timeoutIntervalForResource: nil
      )
    }
    self.apiSessionOptions = apiOptions
    self.transferSessionOptions = transferOptions

    let initialTrust = sessionFactory.trustConfiguration
    self.cachedTrustConfiguration = initialTrust
    let apiTrustDelegate = OutpostTLSTrustSessionDelegate(trustConfiguration: initialTrust)
    self.apiTrustDelegate = apiTrustDelegate
    self.apiSession = sessionFactory.makeSession(
      options: apiOptions,
      delegate: apiTrustDelegate,
      delegateQueue: nil
    )

    let transferDelegate = StreamingTransferSessionDelegate(
      trustDelegate: OutpostTLSTrustSessionDelegate(trustConfiguration: initialTrust)
    )
    self.transferDelegate = transferDelegate
    self.transferSession = sessionFactory.makeSession(
      options: transferOptions,
      delegate: transferDelegate,
      delegateQueue: nil
    )
  }

  deinit {
    sessionLock.lock()
    let currentAPI = apiSession
    let currentTransfer = transferSession
    sessionLock.unlock()
    currentAPI.finishTasksAndInvalidate()
    currentTransfer.finishTasksAndInvalidate()
  }

  private func reloadSessionsIfTrustChanged() {
    let latestTrust = sessionFactory.trustConfiguration
    var staleAPI: URLSession?
    var staleTransfer: URLSession?
    sessionLock.lock()
    if cachedTrustConfiguration != latestTrust {
      staleAPI = apiSession
      staleTransfer = transferSession
      let nextAPIDelegate = OutpostTLSTrustSessionDelegate(trustConfiguration: latestTrust)
      let nextAPISession = sessionFactory.makeSession(
        options: apiSessionOptions,
        delegate: nextAPIDelegate,
        delegateQueue: nil
      )
      let nextTransferDelegate = StreamingTransferSessionDelegate(
        trustDelegate: OutpostTLSTrustSessionDelegate(trustConfiguration: latestTrust)
      )
      let nextTransferSession = sessionFactory.makeSession(
        options: transferSessionOptions,
        delegate: nextTransferDelegate,
        delegateQueue: nil
      )
      self.cachedTrustConfiguration = latestTrust
      self.apiTrustDelegate = nextAPIDelegate
      self.apiSession = nextAPISession
      self.transferDelegate = nextTransferDelegate
      self.transferSession = nextTransferSession
    }
    sessionLock.unlock()
    staleAPI?.finishTasksAndInvalidate()
    staleTransfer?.finishTasksAndInvalidate()
  }

  private func activeAPISession() -> (URLSession, OutpostTLSTrustSessionDelegate) {
    reloadSessionsIfTrustChanged()
    sessionLock.lock()
    defer { sessionLock.unlock() }
    return (apiSession, apiTrustDelegate)
  }

  private func activeTransferSession() -> (URLSession, StreamingTransferSessionDelegate) {
    reloadSessionsIfTrustChanged()
    sessionLock.lock()
    defer { sessionLock.unlock() }
    return (transferSession, transferDelegate)
  }

  public func send(_ request: FileProviderHttpRequest) throws -> FileProviderHttpResponse {
    let urlRequest = Self.buildURLRequest(request, includeBody: true)
    let semaphore = DispatchSemaphore(value: 0)
    let box = SyncResultBox<FileProviderHttpResponse>()
    let host = request.url.host ?? ""
    let port = request.url.port ?? (request.url.scheme?.lowercased() == "https" ? 443 : 80)
    let (activeSession, activeTrustDelegate) = activeAPISession()
    let task = activeSession.dataTask(with: urlRequest) { data, response, error in
      if let error {
        if let urlError = error as? URLError, urlError.code == .cancelled,
           let tlsFailure = activeTrustDelegate.consumeTrustFailure(forHost: host, port: port) {
          box.result = .failure(tlsFailure)
        } else {
          box.result = .failure(error)
        }
      } else if let http = response as? HTTPURLResponse {
        box.result = .success(
          FileProviderHttpResponse(
            statusCode: http.statusCode,
            headers: StreamingTransferSessionDelegate.extractHeaders(http),
            body: data ?? Data()
          )
        )
      } else {
        box.result = .failure(URLError(.badServerResponse))
      }
      semaphore.signal()
    }
    task.resume()
    semaphore.wait()
    return try Self.unwrap(box.result)
  }

  public func downloadToFile(
    _ request: FileProviderHttpRequest,
    destinationURL: URL
  ) throws -> FileProviderDownloadResponse {
    try downloadToFile(request, destinationURL: destinationURL, progress: nil)
  }

  public func downloadToFile(
    _ request: FileProviderHttpRequest,
    destinationURL: URL,
    progress: Progress?
  ) throws -> FileProviderDownloadResponse {
    if progress?.isCancelled == true {
      throw URLError(.cancelled)
    }

    let urlRequest = Self.buildURLRequest(request, includeBody: false)
    let state = StreamingTransferTaskState(kind: .download(destinationURL: destinationURL), progress: progress)
    let (activeSession, activeDelegate) = activeTransferSession()
    let task = activeSession.downloadTask(with: urlRequest)
    activeDelegate.register(state, for: task)

    let previousCancelHandler = progress?.cancellationHandler
    if let progress {
      progress.cancellationHandler = { [weak task] in
        task?.cancel()
        previousCancelHandler?()
      }
    }
    defer {
      if let progress {
        progress.cancellationHandler = previousCancelHandler
      }
    }

    task.resume()
    if progress?.isCancelled == true {
      task.cancel()
    }
    state.semaphore.wait()

    state.lock.lock()
    let result = state.downloadResult
    state.lock.unlock()
    return try Self.unwrap(result)
  }

  public func uploadFile(
    _ request: FileProviderHttpRequest,
    fileURL: URL
  ) throws -> FileProviderHttpResponse {
    try uploadFile(request, fileURL: fileURL, progress: nil)
  }

  public func uploadFile(
    _ request: FileProviderHttpRequest,
    fileURL: URL,
    progress: Progress?
  ) throws -> FileProviderHttpResponse {
    if progress?.isCancelled == true {
      throw URLError(.cancelled)
    }

    let urlRequest = Self.buildURLRequest(request, includeBody: false)
    let expectedByteCount = (try? FileManager.default.attributesOfItem(atPath: fileURL.path)[.size] as? NSNumber)?.int64Value
    let state = StreamingTransferTaskState(
      kind: .upload(expectedByteCount: expectedByteCount),
      progress: progress
    )
    let (activeSession, activeDelegate) = activeTransferSession()
    let task = activeSession.uploadTask(with: urlRequest, fromFile: fileURL)
    activeDelegate.register(state, for: task)

    let previousCancelHandler = progress?.cancellationHandler
    if let progress {
      progress.cancellationHandler = { [weak task] in
        task?.cancel()
        previousCancelHandler?()
      }
    }
    defer {
      if let progress {
        progress.cancellationHandler = previousCancelHandler
      }
    }

    task.resume()
    if progress?.isCancelled == true {
      task.cancel()
    }
    state.semaphore.wait()

    state.lock.lock()
    let result = state.uploadResult
    state.lock.unlock()
    return try Self.unwrap(result)
  }

  private static func buildURLRequest(_ request: FileProviderHttpRequest, includeBody: Bool) -> URLRequest {
    var urlRequest = URLRequest(url: request.url)
    urlRequest.httpMethod = request.method
    if includeBody {
      urlRequest.httpBody = request.body
    }
    for (name, value) in request.headers {
      urlRequest.setValue(value, forHTTPHeaderField: name)
    }
    return urlRequest
  }

  private static func unwrap<T>(_ result: Result<T, Error>?) throws -> T {
    switch result {
    case .success(let value):
      return value
    case .failure(let error):
      throw error
    case .none:
      throw URLError(.unknown)
    }
  }
}

public enum FileProviderInstanceURLResolver {
  public static func normalizeOrigin(_ raw: String) -> String? {
    TransferHTTP.normalizeOrigin(raw)
  }

  public static func resolve(
    instanceUrl: String,
    apiPath: String,
    queryItems: [URLQueryItem] = []
  ) -> URL? {
    guard let normalizedOrigin = normalizeOrigin(instanceUrl),
          var components = URLComponents(string: normalizedOrigin) else {
      return nil
    }
    let cleanPath = apiPath.hasPrefix("/") ? apiPath : "/\(apiPath)"
    components.path = cleanPath
    components.queryItems = queryItems.isEmpty ? nil : queryItems
    components.fragment = nil
    return components.url
  }

  public static func isOfflineOrNetworkError(_ error: Error) -> Bool {
    let nsError = error as NSError
    if nsError.domain == NSURLErrorDomain {
      let offlineCodes: Set<Int> = [
        NSURLErrorNotConnectedToInternet,
        NSURLErrorNetworkConnectionLost,
        NSURLErrorTimedOut,
        NSURLErrorCannotFindHost,
        NSURLErrorCannotConnectToHost,
        NSURLErrorDNSLookupFailed,
        NSURLErrorDataNotAllowed,
        NSURLErrorInternationalRoamingOff,
        NSURLErrorCallIsActive,
      ]
      return offlineCodes.contains(nsError.code)
    }
    if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? Error {
      return isOfflineOrNetworkError(underlying)
    }
    return false
  }
}

public enum FileProviderAuthHelper {
  public struct AuthenticatedContext: Equatable, Sendable {
    public let instanceUrl: String
    public let accessToken: String
    public let userId: String?

    public init(instanceUrl: String, accessToken: String, userId: String?) {
      self.instanceUrl = instanceUrl
      self.accessToken = accessToken
      self.userId = userId
    }
  }

  public enum TokenOutcome: Equatable, Sendable {
    case ready(AuthenticatedContext)
    case unauthenticated
    case revoked(action: DriveRevocationAction)
    case appTooOld(minProtocolRevision: Int?, serverVersion: String?)
    case configurationError(String)
    case transientFailure(String)
  }

  public static func acquireAccessToken(
    authStore: OutpostAuthStoreCore,
    now: Date,
    leewaySeconds: TimeInterval = RefreshOptions.defaultLeewaySeconds,
    protocolRevision: Int = RefreshOptions.defaultProtocolRevision,
    lockTimeoutSeconds: TimeInterval? = 5.0
  ) -> TokenOutcome {
    let marker = authStore.getSignInMarker()
    guard marker.signedIn else {
      return unauthenticatedOrPendingRevocation(authStore: authStore)
    }

    switch authStore.readCredentials() {
    case .empty, .unreadable:
      return unauthenticatedOrPendingRevocation(authStore: authStore)
    case .configurationError(_, let message):
      return .configurationError(message)
    case .temporarilyUnavailable(_, let message):
      return .transientFailure(message)
    case .ok(let record):
      let hasPendingAttempt = !(record.pendingAttemptId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
      if !hasPendingAttempt,
         !record.accessToken.isEmpty,
         let expiresAt = OutpostAuthStoreCore.parseISO8601(record.accessExpiresAt),
         expiresAt.timeIntervalSince(now) > leewaySeconds {
        return .ready(
          AuthenticatedContext(
            instanceUrl: record.instanceUrl,
            accessToken: record.accessToken,
            userId: marker.userId
          )
        )
      }

      let refreshResult = authStore.refresh(
        options: RefreshOptions(
          force: false,
          staleAccessToken: nil,
          leewaySeconds: leewaySeconds,
          protocolRevision: protocolRevision,
          devicePlatform: authStore.profile.defaultDevicePlatform,
          lockTimeoutSeconds: lockTimeoutSeconds
        )
      )
      return mapRefreshResult(refreshResult, fallbackInstanceUrl: record.instanceUrl, userId: marker.userId)
    }
  }

  public static func refreshAfterUnauthorized(
    authStore: OutpostAuthStoreCore,
    staleAccessToken: String,
    fallbackInstanceUrl: String,
    userId: String?,
    protocolRevision: Int = RefreshOptions.defaultProtocolRevision,
    lockTimeoutSeconds: TimeInterval? = 5.0
  ) -> TokenOutcome {
    let refreshResult = authStore.refresh(
      options: RefreshOptions(
        force: true,
        staleAccessToken: staleAccessToken,
        protocolRevision: protocolRevision,
        devicePlatform: authStore.profile.defaultDevicePlatform,
        lockTimeoutSeconds: lockTimeoutSeconds
      )
    )
    return mapRefreshResult(refreshResult, fallbackInstanceUrl: fallbackInstanceUrl, userId: userId)
  }

  private static func unauthenticatedOrPendingRevocation(
    authStore: OutpostAuthStoreCore
  ) -> TokenOutcome {
    guard authStore.profile == .drive else {
      return .unauthenticated
    }
    switch authStore.readPendingRevocationMarkerStatus() {
    case .present(let pending):
      return .revoked(action: pending.action)
    case .corrupted(let detail):
      return .configurationError(detail)
    case .none:
      return .unauthenticated
    }
  }

  private static func mapRefreshResult(
    _ result: RefreshResult,
    fallbackInstanceUrl: String,
    userId: String?
  ) -> TokenOutcome {
    switch result {
    case .ok(let accessToken, _, _):
      return .ready(
        AuthenticatedContext(
          instanceUrl: fallbackInstanceUrl,
          accessToken: accessToken,
          userId: userId
        )
      )
    case .noCredentials, .terminalRejected:
      return .unauthenticated
    case .revoked(let action):
      return .revoked(action: action)
    case .configurationError(_, let message):
      return .configurationError(message)
    case .transientError(let message, _, _):
      return .transientFailure(message)
    case .appTooOld(let minRev, let serverVersion):
      return .appTooOld(minProtocolRevision: minRev, serverVersion: serverVersion)
    }
  }
}
