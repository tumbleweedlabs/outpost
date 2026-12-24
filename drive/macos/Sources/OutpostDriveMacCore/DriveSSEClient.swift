import FileProvider
import Foundation
import OutpostAuthStoreCore

// MARK: - SSE Event Models

public struct DriveSSEItemChangedEvent: Codable, Equatable, Sendable {
  public let seq: Int64
  public let pillar: String
  public let resourceType: String
  public let resourceId: String
  public let parentId: String?
  public let etag: String?
  public let op: String

  public enum CodingKeys: String, CodingKey {
    case seq
    case pillar
    case resourceType = "resource_type"
    case resourceId = "resource_id"
    case parentId = "parent_id"
    case etag
    case op
  }
}

public struct DriveSSEResyncRequiredEvent: Codable, Equatable, Sendable {
  public let reason: String
  public let latestSeq: Int64

  public enum CodingKeys: String, CodingKey {
    case reason
    case latestSeq = "latest_seq"
  }
}

public struct DriveSSEAuthRevokedEvent: Codable, Equatable, Sendable {
  public let reason: String

  public init(reason: String) {
    self.reason = reason
  }
}

public struct DriveSSEAuthExpiredEvent: Codable, Equatable, Sendable {
  public let reason: String

  public init(reason: String) {
    self.reason = reason
  }
}

public struct DriveSSEJobUpdatedEvent: Codable, Equatable, Sendable {
  public let jobId: String
  public let kind: String
  public let status: String
  public let lastError: String?

  public enum CodingKeys: String, CodingKey {
    case jobId = "job_id"
    case kind
    case status
    case lastError = "last_error"
  }
}

public struct DriveSSEPreviewReadyEvent: Codable, Equatable, Sendable {
  public let itemId: String
  public let variant: String
  public let displayPreview: Bool

  public enum CodingKeys: String, CodingKey {
    case itemId = "item_id"
    case variant
    case displayPreview = "display_preview"
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.itemId = try container.decode(String.self, forKey: .itemId)
    self.variant = try container.decode(String.self, forKey: .variant)
    self.displayPreview = try container.decodeIfPresent(Bool.self, forKey: .displayPreview) ?? false
  }
}

public struct DriveSSESyncStatusEvent: Codable, Equatable, Sendable {
  public let pillar: String
  public let connectionId: String?
  public let state: String
  public let detail: String?

  public enum CodingKeys: String, CodingKey {
    case pillar
    case connectionId = "connection_id"
    case state
    case detail
  }
}

public enum DriveSSEEvent: Equatable, Sendable {
  case itemChanged(DriveSSEItemChangedEvent)
  case resyncRequired(DriveSSEResyncRequiredEvent)
  case authRevoked(DriveSSEAuthRevokedEvent)
  case authExpired(DriveSSEAuthExpiredEvent)
  case jobUpdated(DriveSSEJobUpdatedEvent)
  case previewReady(DriveSSEPreviewReadyEvent)
  case syncStatus(DriveSSESyncStatusEvent)
  case unknown(event: String, id: String?, data: String)
}

public struct DriveSSEFrame: Equatable, Sendable {
  public let id: String?
  public let event: String?
  public let data: String
  public let retryMilliseconds: Int?

  public init(id: String?, event: String?, data: String, retryMilliseconds: Int? = nil) {
    self.id = id
    self.event = event
    self.data = data
    self.retryMilliseconds = retryMilliseconds
  }
}

public enum DriveSSEParserError: Error, Equatable, LocalizedError, Sendable {
  case bufferExceeded(maxBytes: Int)
  case invalidUTF8
  case invalidPayload(event: String, detail: String)

  public var errorDescription: String? {
    switch self {
    case .bufferExceeded(let maxBytes):
      return "SSE line buffer exceeded maximum allowed size (\(maxBytes) bytes)."
    case .invalidUTF8:
      return "SSE stream contained invalid UTF-8 bytes."
    case .invalidPayload(let event, let detail):
      return "Invalid SSE payload for '\(event)': \(detail)"
    }
  }
}

/// Incremental W3C Server-Sent Events parser supporting `\n`, `\r\n`, and bare `\r`
/// line endings across arbitrary chunk boundaries with bounded buffer protection.
public struct DriveSSEParser: Sendable {
  public static let maxBufferBytes = 2 * 1024 * 1024

  private var buffer = Data()
  private var sawTrailingCR = false
  private var currentId: String?
  private var currentEvent: String?
  private var currentData: [String] = []
  private var currentRetryMs: Int?
  private var pendingFrames: [DriveSSEFrame] = []

  public init() {}

  public mutating func push(_ chunk: Data) throws -> [DriveSSEFrame] {
    guard buffer.count + chunk.count <= Self.maxBufferBytes else {
      throw DriveSSEParserError.bufferExceeded(maxBytes: Self.maxBufferBytes)
    }

    var startIdx = chunk.startIndex
    if sawTrailingCR {
      sawTrailingCR = false
      if startIdx < chunk.endIndex, chunk[startIdx] == 0x0A {
        startIdx = chunk.index(after: startIdx)
      }
    }
    if startIdx < chunk.endIndex {
      buffer.append(chunk[startIdx..<chunk.endIndex])
    }

    var scanIndex = buffer.startIndex
    while scanIndex < buffer.endIndex {
      let byte = buffer[scanIndex]
      if byte == 0x0A || byte == 0x0D {
        let lineBytes = Data(buffer[buffer.startIndex..<scanIndex])
        var nextIndex = buffer.index(after: scanIndex)
        if byte == 0x0D {
          if nextIndex < buffer.endIndex {
            if buffer[nextIndex] == 0x0A {
              nextIndex = buffer.index(after: nextIndex)
            }
          } else {
            sawTrailingCR = true
          }
        }
        buffer.removeSubrange(buffer.startIndex..<nextIndex)
        guard let line = String(data: lineBytes, encoding: .utf8) else {
          throw DriveSSEParserError.invalidUTF8
        }
        processLine(line)
        scanIndex = buffer.startIndex
      } else {
        scanIndex = buffer.index(after: scanIndex)
      }
    }

    let drained = pendingFrames
    pendingFrames.removeAll(keepingCapacity: true)
    return drained
  }

  private mutating func processLine(_ line: String) {
    if line.isEmpty {
      if !currentData.isEmpty {
        pendingFrames.append(
          DriveSSEFrame(
            id: currentId,
            event: currentEvent,
            data: currentData.joined(separator: "\n"),
            retryMilliseconds: currentRetryMs
          )
        )
        currentData.removeAll(keepingCapacity: true)
      }
      currentId = nil
      currentEvent = nil
      currentRetryMs = nil
      return
    }
    if line.hasPrefix(":") {
      return
    }
    let field: String
    let value: String
    if let colonIdx = line.firstIndex(of: ":") {
      field = String(line[..<colonIdx])
      let afterColon = line[line.index(after: colonIdx)...]
      value = afterColon.hasPrefix(" ") ? String(afterColon.dropFirst()) : String(afterColon)
    } else {
      field = line
      value = ""
    }

    switch field {
    case "event":
      currentEvent = value
    case "data":
      currentData.append(value)
    case "id":
      if !value.contains("\0") {
        currentId = value
      }
    case "retry":
      if let ms = Int(value), ms >= 0 {
        currentRetryMs = ms
      }
    default:
      break
    }
  }

  public static func decodeEvent(from frame: DriveSSEFrame) throws -> DriveSSEEvent {
    let eventName = frame.event ?? "message"
    let decoder = JSONDecoder()
    let data = Data(frame.data.utf8)
    do {
      switch eventName {
      case "item.changed":
        return .itemChanged(try decoder.decode(DriveSSEItemChangedEvent.self, from: data))
      case "resync.required":
        return .resyncRequired(try decoder.decode(DriveSSEResyncRequiredEvent.self, from: data))
      case "auth.revoked":
        return .authRevoked(try decoder.decode(DriveSSEAuthRevokedEvent.self, from: data))
      case "auth.expired":
        return .authExpired(try decoder.decode(DriveSSEAuthExpiredEvent.self, from: data))
      case "job.updated":
        return .jobUpdated(try decoder.decode(DriveSSEJobUpdatedEvent.self, from: data))
      case "preview.ready":
        return .previewReady(try decoder.decode(DriveSSEPreviewReadyEvent.self, from: data))
      case "sync.status":
        return .syncStatus(try decoder.decode(DriveSSESyncStatusEvent.self, from: data))
      default:
        return .unknown(event: eventName, id: frame.id, data: frame.data)
      }
    } catch {
      throw DriveSSEParserError.invalidPayload(event: eventName, detail: error.localizedDescription)
    }
  }
}

// MARK: - Backoff Policy & Injectable Async Sleeper

/// Exponential backoff with symmetric jitter for SSE reconnects.
public struct DriveSSEBackoffPolicy: Equatable, Sendable {
  public let baseDelaySeconds: TimeInterval
  public let maxDelaySeconds: TimeInterval
  public let multiplier: Double
  public let jitterFraction: Double

  public init(
    baseDelaySeconds: TimeInterval = 1.0,
    maxDelaySeconds: TimeInterval = 60.0,
    multiplier: Double = 2.0,
    jitterFraction: Double = 0.25
  ) {
    self.baseDelaySeconds = max(0.05, baseDelaySeconds)
    self.maxDelaySeconds = max(self.baseDelaySeconds, maxDelaySeconds)
    self.multiplier = max(1.0, multiplier)
    self.jitterFraction = min(max(0.0, jitterFraction), 1.0)
  }

  /// Computes delay for zero-based `attempt` using `randomUnit` in `[0, 1)`.
  public func delaySeconds(attempt: Int, randomUnit: Double) -> TimeInterval {
    let clampedAttempt = max(0, min(attempt, 30))
    let raw = min(maxDelaySeconds, baseDelaySeconds * pow(multiplier, Double(clampedAttempt)))
    guard jitterFraction > 0 else { return raw }
    let unit = min(max(0.0, randomUnit), 1.0)
    // Map [0, 1] -> [1 - jitterFraction, 1 + jitterFraction], capped at maxDelaySeconds.
    let factor = (1.0 - jitterFraction) + (2.0 * jitterFraction * unit)
    return min(maxDelaySeconds, max(0.0, raw * factor))
  }
}

/// Injectable delay seam so tests verify exact backoff/debounce behavior with zero wall-clock sleeps.
public protocol DriveAsyncDelaying: Sendable {
  func sleep(seconds: TimeInterval) async throws
}

public struct SystemDriveAsyncDelayer: DriveAsyncDelaying {
  public init() {}

  public func sleep(seconds: TimeInterval) async throws {
    guard seconds > 0 else { return }
    let nanos = UInt64(min(seconds, 3600) * 1_000_000_000)
    try await Task.sleep(nanoseconds: nanos)
  }
}

// MARK: - Streaming SSE Transport

public struct DriveSSEStreamResponse: Sendable {
  public let statusCode: Int
  public let headers: [String: String]
  public let bodyChunks: AsyncThrowingStream<Data, Error>

  public init(
    statusCode: Int,
    headers: [String: String],
    bodyChunks: AsyncThrowingStream<Data, Error>
  ) {
    self.statusCode = statusCode
    self.headers = headers
    self.bodyChunks = bodyChunks
  }
}

public protocol DriveSSETransport: Sendable {
  func openStream(request: URLRequest) async throws -> DriveSSEStreamResponse
}

/// Custom-CA-aware `URLSession` streaming transport for `GET /api/v1/events?pillars=drive`.
public final class URLSessionDriveSSETransport: DriveSSETransport, @unchecked Sendable {
  private let sessionFactoryProvider: @Sendable () throws -> OutpostURLSessionFactoring
  private let idleTimeoutSeconds: TimeInterval

  public init(
    customCAStore: OutpostDriveCustomCAStore,
    idleTimeoutSeconds: TimeInterval = 75.0
  ) {
    self.sessionFactoryProvider = { try customCAStore.makeSessionFactory() }
    self.idleTimeoutSeconds = idleTimeoutSeconds
  }

  public init(
    sessionFactory: OutpostURLSessionFactoring,
    idleTimeoutSeconds: TimeInterval = 75.0
  ) {
    self.sessionFactoryProvider = { sessionFactory }
    self.idleTimeoutSeconds = idleTimeoutSeconds
  }

  public func openStream(request: URLRequest) async throws -> DriveSSEStreamResponse {
    let factory = try sessionFactoryProvider()
    let trustDelegate = factory.makeTrustDelegate()
    let streamDelegate = StreamingURLSessionDelegate(
      trustDelegate: trustDelegate,
      host: request.url?.host ?? "",
      port: request.url?.port ?? (request.url?.scheme?.lowercased() == "https" ? 443 : 80)
    )
    let session = factory.makeSession(
      options: OutpostURLSessionOptions(
        timeoutIntervalForRequest: idleTimeoutSeconds,
        timeoutIntervalForResource: nil,
        waitsForConnectivity: false
      ),
      delegate: streamDelegate,
      delegateQueue: nil
    )

    let task = session.dataTask(with: request)
    streamDelegate.attach(session: session, task: task)

    return try await withTaskCancellationHandler {
      try await streamDelegate.startAndAwaitResponse()
    } onCancel: {
      streamDelegate.cancel()
    }
  }
}

private final class StreamingURLSessionDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private let trustDelegate: OutpostTLSTrustSessionDelegate
  private let host: String
  private let port: Int
  private let lock = NSLock()
  private var session: URLSession?
  private var task: URLSessionDataTask?
  private var responseContinuation: CheckedContinuation<DriveSSEStreamResponse, Error>?
  private var chunkContinuation: AsyncThrowingStream<Data, Error>.Continuation?
  private var cancelled = false

  init(trustDelegate: OutpostTLSTrustSessionDelegate, host: String, port: Int) {
    self.trustDelegate = trustDelegate
    self.host = host
    self.port = port
    super.init()
  }

  func attach(session: URLSession, task: URLSessionDataTask) {
    lock.withLock {
      self.session = session
      self.task = task
    }
  }

  func startAndAwaitResponse() async throws -> DriveSSEStreamResponse {
    try await withCheckedThrowingContinuation { continuation in
      let taskToResume: URLSessionDataTask? = lock.withLock {
        if cancelled {
          return nil
        }
        responseContinuation = continuation
        return task
      }
      if let taskToResume {
        taskToResume.resume()
      } else {
        continuation.resume(throwing: CancellationError())
      }
    }
  }

  func cancel() {
    let (taskToCancel, sessionToInvalidate, respCont, bodyCont) = lock.withLock {
      () -> (
        URLSessionDataTask?,
        URLSession?,
        CheckedContinuation<DriveSSEStreamResponse, Error>?,
        AsyncThrowingStream<Data, Error>.Continuation?
      ) in
      cancelled = true
      let t = task
      let s = session
      let r = responseContinuation
      let b = chunkContinuation
      task = nil
      session = nil
      responseContinuation = nil
      chunkContinuation = nil
      return (t, s, r, b)
    }
    taskToCancel?.cancel()
    sessionToInvalidate?.invalidateAndCancel()
    respCont?.resume(throwing: CancellationError())
    bodyCont?.finish(throwing: CancellationError())
  }

  func urlSession(
    _ session: URLSession,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    trustDelegate.handleChallenge(challenge, onTrustRejected: nil, completionHandler: completionHandler)
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    guard SameOriginRedirectSessionDelegate.isSameOrigin(
      original: task.originalRequest?.url,
      redirected: request.url
    ) else {
      completionHandler(nil)
      return
    }
    completionHandler(request)
  }

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    guard let http = response as? HTTPURLResponse else {
      let respCont = lock.withLock { () -> CheckedContinuation<DriveSSEStreamResponse, Error>? in
        let c = responseContinuation
        responseContinuation = nil
        return c
      }
      respCont?.resume(throwing: URLError(.badServerResponse))
      completionHandler(.cancel)
      session.invalidateAndCancel()
      return
    }

    var headers: [String: String] = [:]
    for (k, v) in http.allHeaderFields {
      headers[String(describing: k)] = String(describing: v)
    }

    let stream = AsyncThrowingStream<Data, Error> { continuation in
      self.lock.withLock {
        self.chunkContinuation = continuation
      }
      continuation.onTermination = { [weak self] _ in
        self?.cancel()
      }
    }

    let respCont = lock.withLock { () -> CheckedContinuation<DriveSSEStreamResponse, Error>? in
      let c = responseContinuation
      responseContinuation = nil
      return c
    }

    respCont?.resume(
      returning: DriveSSEStreamResponse(
        statusCode: http.statusCode,
        headers: headers,
        bodyChunks: stream
      )
    )
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    let cont = lock.withLock { chunkContinuation }
    cont?.yield(data)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    let (respCont, bodyCont, wasCancelled) = lock.withLock {
      () -> (
        CheckedContinuation<DriveSSEStreamResponse, Error>?,
        AsyncThrowingStream<Data, Error>.Continuation?,
        Bool
      ) in
      let r = responseContinuation
      let b = chunkContinuation
      let c = cancelled
      responseContinuation = nil
      chunkContinuation = nil
      self.task = nil
      self.session = nil
      return (r, b, c)
    }

    session.finishTasksAndInvalidate()

    if let error {
      let resolvedError: Error
      if !wasCancelled,
         let urlError = error as? URLError,
         urlError.code == .cancelled,
         let tlsFailure = trustDelegate.consumeTrustFailure(forHost: host, port: port) {
        resolvedError = tlsFailure
      } else {
        resolvedError = error
      }
      respCont?.resume(throwing: resolvedError)
      bodyCont?.finish(throwing: resolvedError)
    } else {
      respCont?.resume(throwing: URLError(.badServerResponse))
      bodyCont?.finish()
    }
  }
}

// MARK: - Authenticated Live SSE Client

public struct DriveSSEClientConfiguration: Equatable, Sendable {
  public let protocolRevision: Int
  public let debounceSeconds: TimeInterval
  public let backoff: DriveSSEBackoffPolicy
  public let deviceName: String?
  public let appVersion: String?

  public init(
    protocolRevision: Int = RefreshOptions.defaultProtocolRevision,
    debounceSeconds: TimeInterval = 0.35,
    backoff: DriveSSEBackoffPolicy = DriveSSEBackoffPolicy(),
    deviceName: String? = nil,
    appVersion: String? = nil
  ) {
    self.protocolRevision = protocolRevision
    self.debounceSeconds = max(0.0, debounceSeconds)
    self.backoff = backoff
    self.deviceName = deviceName
    self.appVersion = appVersion
  }
}

/// Authenticated live SSE client for `GET /api/v1/events?pillars=drive`.
///
/// Key behaviors:
/// - Performs an immediate `.workingSet` `signalEnumerator` refresh on launch (when not paused/locked).
/// - Debounces bursts of `item.changed` / `resync.required` / `job.updated` events into a single
///   `.workingSet` `signalEnumerator` call.
/// - Reconnects with exponential backoff + jitter and forwards `Last-Event-ID`.
/// - Keeps revocation protection live even while sync is paused: `event: auth.revoked` ALWAYS
///   dispatches `onAuthRevoked` immediately without debounce.
/// - Handles `401` / `auth.expired` via `OutpostAuthStoreCore.refresh(force: true)` and routes
///   `.revoked(action:)` to `onConfirmedRevocation`.
/// - Handles `426 app_too_old` by recording compatibility state without wiping or revoking.
public actor DriveSSEClient {
  public let authStore: OutpostAuthStoreCore
  public let controlStateStore: ControlStateStore
  public let domainController: DriveDomainLifecycleController
  public let transport: DriveSSETransport
  public let configuration: DriveSSEClientConfiguration

  private let delayer: DriveAsyncDelaying
  private let randomUnit: @Sendable () -> Double
  private let clock: @Sendable () -> Date
  private let onAuthRevoked: (@Sendable (String) async -> Void)?
  private let onConfirmedRevocation: (@Sendable (DriveRevocationAction) async -> Void)?
  private let onConnectionStateChanged: (@Sendable (Bool) async -> Void)?
  private let onEvent: (@Sendable (DriveSSEEvent) async -> Void)?
  private let refreshQueue = DispatchQueue(
    label: "com.tumbleweedlabs.outpost.drive.sse-refresh",
    attributes: .concurrent
  )

  private var generation: UInt64 = 0
  private var runTask: Task<Void, Never>?
  private var activeStreamTask: Task<Void, Never>?
  private var debounceTask: Task<Void, Never>?
  private var reconnectWakeContinuation: CheckedContinuation<Void, Never>?
  private var lastEventId: String?
  private var lastAccountIdentity: String?
  private var isConnected = false
  private var isStopped = true

  public init(
    authStore: OutpostAuthStoreCore,
    controlStateStore: ControlStateStore,
    domainController: DriveDomainLifecycleController,
    transport: DriveSSETransport,
    configuration: DriveSSEClientConfiguration = DriveSSEClientConfiguration(),
    delayer: DriveAsyncDelaying = SystemDriveAsyncDelayer(),
    randomUnit: @escaping @Sendable () -> Double = { Double.random(in: 0..<1) },
    clock: @escaping @Sendable () -> Date = { Date() },
    onAuthRevoked: (@Sendable (String) async -> Void)? = nil,
    onConfirmedRevocation: (@Sendable (DriveRevocationAction) async -> Void)? = nil,
    onConnectionStateChanged: (@Sendable (Bool) async -> Void)? = nil,
    onEvent: (@Sendable (DriveSSEEvent) async -> Void)? = nil
  ) {
    self.authStore = authStore
    self.controlStateStore = controlStateStore
    self.domainController = domainController
    self.transport = transport
    self.configuration = configuration
    self.delayer = delayer
    self.randomUnit = randomUnit
    self.clock = clock
    self.onAuthRevoked = onAuthRevoked
    self.onConfirmedRevocation = onConfirmedRevocation
    self.onConnectionStateChanged = onConnectionStateChanged
    self.onEvent = onEvent
  }

  public var connected: Bool {
    isConnected
  }

  public var currentLastEventId: String? {
    lastEventId
  }

  /// Starts the live SSE loop and triggers an immediate `.workingSet` refresh on launch
  /// (unless sync is currently paused or the account is locked). Safe to call again after
  /// a prior loop exited (e.g. after lock+unlock, sign-out+sign-in, or false-positive revocation).
  public func start() {
    guard runTask == nil else { return }
    generation &+= 1
    let gen = generation
    isStopped = false
    runTask = Task { [weak self] in
      await self?.runLoop(generation: gen)
    }
  }

  public func stop() {
    generation &+= 1
    isStopped = true
    runTask?.cancel()
    runTask = nil
    activeStreamTask?.cancel()
    activeStreamTask = nil
    debounceTask?.cancel()
    debounceTask = nil
    if let wake = reconnectWakeContinuation {
      reconnectWakeContinuation = nil
      wake.resume()
    }
    if isConnected {
      isConnected = false
      let hook = onConnectionStateChanged
      Task { await hook?(false) }
    }
  }

  /// Wakes an in-progress backoff sleep AND cancels any open stream so a network path
  /// switch immediately replaces a potentially half-open socket without waiting 75s.
  public func wakeForImmediateReconnect() {
    if let wake = reconnectWakeContinuation {
      reconnectWakeContinuation = nil
      wake.resume()
    }
    activeStreamTask?.cancel()
  }

  private func runLoop(generation gen: UInt64) async {
    defer {
      if self.generation == gen {
        self.runTask = nil
        self.activeStreamTask = nil
        self.debounceTask?.cancel()
        self.debounceTask = nil
      }
    }

    // Immediate `.workingSet` refresh on launch when active and unpaused.
    if !controlStateStore.isPaused() && !controlStateStore.isLocked() {
      if case .ok = authStore.readCredentials() {
        try? await domainController.signalWorkingSet()
      }
    }

    var attempt = 0
    var forceRefreshNext = false

    while !isStopped && !Task.isCancelled && self.generation == gen {
      if controlStateStore.isLocked() {
        await setConnected(false, generation: gen)
        break
      }

      let refreshOptions = RefreshOptions(
        force: forceRefreshNext,
        protocolRevision: configuration.protocolRevision,
        deviceName: configuration.deviceName,
        devicePlatform: OutpostClientProfile.drive.defaultDevicePlatform,
        appVersion: configuration.appVersion
      )
      forceRefreshNext = false

      let refreshResult = await runBlockingRefresh(refreshOptions)
      guard !isStopped && !Task.isCancelled && self.generation == gen else { break }

      let accessToken: String
      let instanceUrl: String
      let familyId: String

      switch refreshResult {
      case .ok(let token, _, let fam):
        guard case .ok(let record) = authStore.readCredentials() else {
          await setConnected(false, generation: gen)
          return
        }
        accessToken = token
        instanceUrl = record.instanceUrl
        familyId = fam

      case .noCredentials:
        await setConnected(false, generation: gen)
        return

      case .revoked(let action):
        await setConnected(false, generation: gen)
        await onConfirmedRevocation?(action)
        return

      case .appTooOld(let minRev, _):
        await setConnected(false, generation: gen)
        recordAppTooOld(minRevision: minRev, message: nil)
        return

      case .terminalRejected:
        await setConnected(false, generation: gen)
        await onConfirmedRevocation?(.lock)
        return

      case .configurationError:
        await setConnected(false, generation: gen)
        return

      case .transientError:
        await setConnected(false, generation: gen)
        await waitBackoff(attempt: attempt, generation: gen)
        attempt += 1
        continue
      }

      // Reset `lastEventId` whenever the signed-in `(instanceUrl, familyId)` changes.
      let accountIdentity = "\(OutpostDriveAccountKey.normalizeInstanceUrl(instanceUrl))|\(familyId)"
      if lastAccountIdentity != accountIdentity {
        lastAccountIdentity = accountIdentity
        lastEventId = nil
      }

      guard let eventsURL = Self.buildEventsURL(instanceUrl: instanceUrl) else {
        await setConnected(false, generation: gen)
        return
      }

      var request = URLRequest(url: eventsURL)
      request.httpMethod = "GET"
      request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
      request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
      request.setValue(
        String(configuration.protocolRevision),
        forHTTPHeaderField: OutpostClientProfile.drive.protocolHeaderName
      )
      if let lastId = lastEventId, !lastId.isEmpty {
        request.setValue(lastId, forHTTPHeaderField: "Last-Event-ID")
      }

      let outcomeBox = StreamOutcomeBox()
      let currentStreamTask = Task { [transport, request] in
        do {
          let response = try await transport.openStream(request: request)
          if response.statusCode == 401 {
            outcomeBox.set(.forceRefreshWithBackoff)
            return
          }
          if response.statusCode == 426 {
            var bodyData = Data()
            for try await chunk in response.bodyChunks {
              bodyData.append(chunk)
              if bodyData.count > 16_384 { break }
            }
            let json = (try? JSONSerialization.jsonObject(with: bodyData)) as? [String: Any]
            let minRev = (json?["min_drive_protocol_revision"] as? Int)
              ?? (json?["min_drive_protocol_revision"] as? NSNumber)?.intValue
            let msg = (json?["message"] as? String) ?? (json?["error_description"] as? String)
            self.recordAppTooOld(minRevision: minRev, message: msg)
            outcomeBox.set(.stopLoop)
            return
          }
          guard (200...299).contains(response.statusCode) else {
            outcomeBox.set(.reconnectWithBackoff(resetAttempt: false))
            return
          }

          await self.clearCompatibilityAndResumeIfResolved()
          await self.setConnected(true, generation: gen)

          var parser = DriveSSEParser()
          var receivedValidFrame = false

          for try await chunk in response.bodyChunks {
            if Task.isCancelled {
              outcomeBox.set(.reconnectImmediately)
              return
            }
            let frames = try parser.push(chunk)
            for frame in frames {
              receivedValidFrame = true
              if let frameId = frame.id, !frameId.isEmpty {
                self.updateLastEventId(frameId, generation: gen)
              }
              guard let event = try? DriveSSEParser.decodeEvent(from: frame) else {
                continue
              }
              await self.onEvent?(event)

              switch event {
              case .authRevoked(let revoked):
                await self.handleStreamAuthRevoked(reason: revoked.reason, generation: gen)
                outcomeBox.set(.stopLoop)
                return
              case .authExpired:
                outcomeBox.set(.forceRefreshWithBackoff)
                return
              case .itemChanged, .resyncRequired, .jobUpdated:
                self.handleStreamSyncSignal(generation: gen)
              case .previewReady, .syncStatus, .unknown:
                break
              }
            }
          }
          outcomeBox.set(.reconnectWithBackoff(resetAttempt: receivedValidFrame))
        } catch is CancellationError {
          outcomeBox.set(.reconnectImmediately)
        } catch {
          outcomeBox.set(.reconnectWithBackoff(resetAttempt: false))
        }
      }

      activeStreamTask = currentStreamTask
      await currentStreamTask.value
      activeStreamTask = nil
      await setConnected(false, generation: gen)

      guard !isStopped && !Task.isCancelled && self.generation == gen else {
        return
      }

      switch outcomeBox.get() {
      case .stopLoop:
        return
      case .forceRefreshWithBackoff:
        forceRefreshNext = true
        await waitBackoff(attempt: attempt, generation: gen)
        attempt += 1
      case .reconnectWithBackoff(let resetAttempt):
        if resetAttempt {
          attempt = 0
        }
        await waitBackoff(attempt: attempt, generation: gen)
        attempt += 1
      case .reconnectImmediately:
        // Network path switch cancelled the stale stream — reconnect immediately with attempt reset.
        attempt = 0
      }
    }
  }

  private func runBlockingRefresh(_ options: RefreshOptions) async -> RefreshResult {
    await withCheckedContinuation { continuation in
      refreshQueue.async {
        let result = self.authStore.refresh(options: options)
        continuation.resume(returning: result)
      }
    }
  }

  private func updateLastEventId(_ id: String, generation gen: UInt64) {
    guard self.generation == gen else { return }
    self.lastEventId = id
  }

  private func handleStreamAuthRevoked(reason: String, generation gen: UInt64) async {
    guard self.generation == gen else { return }
    await setConnected(false, generation: gen)
    debounceTask?.cancel()
    debounceTask = nil
    await onAuthRevoked?(reason)
  }

  private func handleStreamSyncSignal(generation gen: UInt64) {
    guard self.generation == gen else { return }
    guard !controlStateStore.isPaused() && !controlStateStore.isLocked() else { return }
    scheduleDebouncedWorkingSetSignal(generation: gen)
  }

  private func scheduleDebouncedWorkingSetSignal(generation gen: UInt64) {
    debounceTask?.cancel()
    let delay = configuration.debounceSeconds
    let delayer = self.delayer
    let domainController = self.domainController
    let controlStore = self.controlStateStore

    debounceTask = Task { [weak self] in
      do {
        if delay > 0 {
          try await delayer.sleep(seconds: delay)
        }
        guard !Task.isCancelled else { return }
        guard await self?.isGenerationCurrent(gen) == true else { return }
        guard !controlStore.isPaused() && !controlStore.isLocked() else { return }
        try? await domainController.signalWorkingSet()
      } catch {
        return
      }
    }
  }

  private func isGenerationCurrent(_ gen: UInt64) -> Bool {
    self.generation == gen && !isStopped
  }

  private func waitBackoff(attempt: Int, generation gen: UInt64) async {
    guard !isStopped && !Task.isCancelled && self.generation == gen else { return }
    let delay = configuration.backoff.delaySeconds(attempt: attempt, randomUnit: randomUnit())
    let sleepTask = Task { [delayer] in
      try? await delayer.sleep(seconds: delay)
    }
    await withTaskCancellationHandler {
      await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        reconnectWakeContinuation = continuation
        Task { [weak self] in
          await sleepTask.value
          await self?.resumeWakeIfWaiting(generation: gen)
        }
      }
    } onCancel: {
      sleepTask.cancel()
    }
    sleepTask.cancel()
  }

  private func resumeWakeIfWaiting(generation gen: UInt64) {
    guard self.generation == gen else { return }
    if let wake = reconnectWakeContinuation {
      reconnectWakeContinuation = nil
      wake.resume()
    }
  }

  private func setConnected(_ connected: Bool, generation gen: UInt64) async {
    guard self.generation == gen else { return }
    guard isConnected != connected else { return }
    isConnected = connected
    await onConnectionStateChanged?(connected)
  }

  private func clearCompatibilityAndResumeIfResolved() async {
    let now = OutpostISO8601.format(clock())
    let cleared = (try? controlStateStore.resolveCompatibilityIfNeeded(
      protocolRevision: configuration.protocolRevision,
      now: now
    )) ?? false
    if cleared {
      try? await domainController.signalErrorResolved(NSFileProviderError(.cannotSynchronize))
      if !controlStateStore.isPaused() && !controlStateStore.isLocked() {
        try? await domainController.signalWorkingSet()
      }
    }
  }

  private func recordAppTooOld(minRevision: Int?, message: String?) {
    let now = OutpostISO8601.format(clock())
    try? controlStateStore.setCompatibility(
      DriveCompatibilityState(
        status: .appTooOld,
        clientProtocolRevision: configuration.protocolRevision,
        serverMinProtocolRevision: minRevision,
        message: message,
        recordedAt: now
      ),
      now: now
    )
  }

  public static func buildEventsURL(instanceUrl: String) -> URL? {
    guard let base = try? DriveOAuthService.resolveEndpointURL(instanceUrl: instanceUrl, path: "/api/v1/events"),
          var components = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
      return nil
    }
    components.queryItems = [URLQueryItem(name: "pillars", value: "drive")]
    return components.url
  }
}

private enum SSEStreamOutcome: Sendable {
  case stopLoop
  case forceRefreshWithBackoff
  case reconnectWithBackoff(resetAttempt: Bool)
  case reconnectImmediately
}

private final class StreamOutcomeBox: @unchecked Sendable {
  private let lock = NSLock()
  private var value: SSEStreamOutcome = .reconnectWithBackoff(resetAttempt: false)

  func set(_ next: SSEStreamOutcome) {
    lock.withLock { value = next }
  }

  func get() -> SSEStreamOutcome {
    lock.withLock { value }
  }
}
