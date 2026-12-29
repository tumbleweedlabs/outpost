import Darwin
import Foundation

/// Request describing a pure-Swift streaming `tus` v1.0 upload directly from disk.
public struct StreamingTusUploadRequest: Equatable, Sendable {
  public static let defaultChunkSizeBytes = 4 * 1024 * 1024

  public let instanceUrl: String
  public let sourceURL: URL
  public let fileName: String
  public let parentId: String?
  public let collision: String?
  public let ifMatch: String?
  public let idempotencyKey: String?
  public let chunkSizeBytes: Int
  /// Optional existing same-origin `tus` upload session URL to resume via `HEAD`.
  public let resumeUploadURL: URL?
  /// Additional headers applied to every `POST`, `HEAD`, and `PATCH` request
  /// (for example `X-Outpost-Drive-Protocol: 1`).
  public let additionalHeaders: [String: String]

  public init(
    instanceUrl: String,
    sourceURL: URL,
    fileName: String,
    parentId: String? = nil,
    collision: String? = nil,
    ifMatch: String? = nil,
    idempotencyKey: String? = nil,
    chunkSizeBytes: Int = StreamingTusUploadRequest.defaultChunkSizeBytes,
    resumeUploadURL: URL? = nil,
    additionalHeaders: [String: String] = [:]
  ) {
    self.instanceUrl = instanceUrl
    self.sourceURL = sourceURL
    self.fileName = fileName
    self.parentId = parentId
    self.collision = collision
    self.ifMatch = ifMatch
    self.idempotencyKey = idempotencyKey
    self.chunkSizeBytes = max(1, chunkSizeBytes)
    self.resumeUploadURL = resumeUploadURL
    self.additionalHeaders = additionalHeaders
  }
}

/// Token provider for `StreamingTusUploader`, supporting single forced refresh on `401`
/// and Instance-origin binding so tokens never cross accounts or servers mid-upload.
public protocol StreamingTusTokenProvider: Sendable {
  func accessToken(forceRefresh: Bool, staleAccessToken: String?) throws -> String?
  func accessToken(forInstanceUrl instanceUrl: String, forceRefresh: Bool, staleAccessToken: String?) throws -> String?
}

public extension StreamingTusTokenProvider {
  func accessToken(forInstanceUrl instanceUrl: String, forceRefresh: Bool, staleAccessToken: String?) throws -> String? {
    try accessToken(forceRefresh: forceRefresh, staleAccessToken: staleAccessToken)
  }
}

public struct StaticTusTokenProvider: StreamingTusTokenProvider {
  public let token: String

  public init(token: String) {
    self.token = token
  }

  public func accessToken(forceRefresh: Bool, staleAccessToken: String?) throws -> String? {
    forceRefresh ? nil : token
  }
}

/// Completed pure-Swift `tus` v1.0 upload outcome.
public struct StreamingTusUploadResult: Equatable, Sendable {
  public let itemId: String
  public let etag: String?
  public let uploadURL: URL
  public let bytesUploaded: Int64

  public init(itemId: String, etag: String?, uploadURL: URL, bytesUploaded: Int64) {
    self.itemId = itemId
    self.etag = etag
    self.uploadURL = uploadURL
    self.bytesUploaded = bytesUploaded
  }
}

/// Typed errors surfaced by `StreamingTusUploader`. Retryable errors preserve `uploadURL`
/// when a session was already created so callers can resume via `HEAD` without restarting.
public enum StreamingTusUploadError: Error, Equatable, LocalizedError, Sendable {
  case invalidInstanceURL(String)
  case invalidUploadLocation(String)
  case unreadableSourceFile(String)
  case sourceFileChanged(String)
  case cancelled
  case unauthenticated
  case tlsError(String)
  case versionConflict(currentETag: String?)
  case appTooOld(message: String)
  case httpError(TransferErrorInfo, uploadURL: URL?)
  case networkError(message: String, uploadURL: URL?)
  case invalidServerResponse(String, uploadURL: URL?)

  public var errorDescription: String? {
    switch self {
    case .invalidInstanceURL(let url):
      return "Invalid Outpost Instance URL: \(url)"
    case .invalidUploadLocation(let loc):
      return "Refused tus upload Location outside the Instance origin: \(loc)"
    case .unreadableSourceFile(let msg):
      return msg
    case .sourceFileChanged(let msg):
      return msg
    case .cancelled:
      return "Upload cancelled."
    case .unauthenticated:
      return "Authentication required to upload to Outpost."
    case .tlsError(let msg):
      return msg
    case .versionConflict:
      return "The file changed on the Outpost server."
    case .appTooOld(let message):
      return message
    case .httpError(let info, _):
      return info.message
    case .networkError(let message, _):
      return message
    case .invalidServerResponse(let message, _):
      return message
    }
  }
}

// MARK: - Immutable Source File Descriptor + Modification Guard

/// Holds a single read-only POSIX file descriptor open across all `tus` chunks and verifies
/// both the descriptor (`fstat`) and path (`stat`) against the initial snapshot so an in-place
/// edit or atomic-rename replacement mid-upload never commits a mixed file.
private final class LockedSourceFile: @unchecked Sendable {
  struct FileSnapshot: Equatable {
    let dev: dev_t
    let ino: ino_t
    let size: Int64
    let mtimeSec: Int
    let mtimeNsec: Int
  }

  let url: URL
  let fileDescriptor: Int32
  let snapshot: FileSnapshot

  init(url: URL) throws {
    self.url = url
    let fd = Darwin.open(url.path, O_RDONLY | O_CLOEXEC)
    guard fd >= 0 else {
      let msg = String(cString: strerror(errno))
      throw StreamingTusUploadError.unreadableSourceFile("Could not open \(url.lastPathComponent): \(msg)")
    }
    var st = stat()
    guard Darwin.fstat(fd, &st) == 0 else {
      let err = errno
      Darwin.close(fd)
      let msg = String(cString: strerror(err))
      throw StreamingTusUploadError.unreadableSourceFile("Could not stat \(url.lastPathComponent): \(msg)")
    }
    guard (st.st_mode & S_IFMT) == S_IFREG else {
      Darwin.close(fd)
      throw StreamingTusUploadError.unreadableSourceFile("\(url.lastPathComponent) is not a regular file.")
    }
    self.fileDescriptor = fd
    self.snapshot = FileSnapshot(
      dev: st.st_dev,
      ino: st.st_ino,
      size: Int64(st.st_size),
      mtimeSec: st.st_mtimespec.tv_sec,
      mtimeNsec: st.st_mtimespec.tv_nsec
    )
  }

  deinit {
    Darwin.close(fileDescriptor)
  }

  func verifyUnchanged() throws {
    var fdStat = stat()
    guard Darwin.fstat(fileDescriptor, &fdStat) == 0 else {
      let msg = String(cString: strerror(errno))
      throw StreamingTusUploadError.unreadableSourceFile("Could not verify open file: \(msg)")
    }
    let currentFd = FileSnapshot(
      dev: fdStat.st_dev,
      ino: fdStat.st_ino,
      size: Int64(fdStat.st_size),
      mtimeSec: fdStat.st_mtimespec.tv_sec,
      mtimeNsec: fdStat.st_mtimespec.tv_nsec
    )
    if currentFd != snapshot {
      throw StreamingTusUploadError.sourceFileChanged(
        "Source file \(url.lastPathComponent) was modified during upload."
      )
    }

    var pathStat = stat()
    guard Darwin.fstatat(AT_FDCWD, url.path, &pathStat, 0) == 0 else {
      throw StreamingTusUploadError.sourceFileChanged(
        "Source file \(url.lastPathComponent) was removed or replaced during upload."
      )
    }
    let currentPath = FileSnapshot(
      dev: pathStat.st_dev,
      ino: pathStat.st_ino,
      size: Int64(pathStat.st_size),
      mtimeSec: pathStat.st_mtimespec.tv_sec,
      mtimeNsec: pathStat.st_mtimespec.tv_nsec
    )
    if currentPath != snapshot {
      throw StreamingTusUploadError.sourceFileChanged(
        "Source file \(url.lastPathComponent) was replaced during upload."
      )
    }
  }

  func readSlice(at offset: Int64, maxLength: Int) throws -> Data {
    var buffer = Data(count: maxLength)
    let bytesRead: Int = buffer.withUnsafeMutableBytes { rawBuf in
      guard let ptr = rawBuf.baseAddress else { return -1 }
      while true {
        let n = Darwin.pread(fileDescriptor, ptr, maxLength, off_t(offset))
        if n < 0 && errno == EINTR {
          continue
        }
        return n
      }
    }
    if bytesRead < 0 {
      let msg = String(cString: strerror(errno))
      throw StreamingTusUploadError.unreadableSourceFile("Disk read failed for \(url.lastPathComponent): \(msg)")
    }
    buffer.count = bytesRead
    return buffer
  }
}

// MARK: - Bounded Disk-to-Stream Pump (Zero Full-File Buffering)

/// Streams a `[offset, offset + length)` byte range directly from an open `LockedSourceFile`
/// into an `InputStream` via `Stream.getBoundStreams`, keeping RAM usage bounded to ~128 KiB
/// regardless of chunk or file size, reporting disk read errors explicitly, and tearing down
/// cleanly on cancellation.
private final class FileSliceStreamPump: NSObject, StreamDelegate, @unchecked Sendable {
  private static let ioBufferSize = 64 * 1024

  let inputStream: InputStream
  private let outputStream: OutputStream
  private let sourceFile: LockedSourceFile
  private var currentOffset: Int64
  private var remainingBytes: Int64
  private var pendingChunk = Data()
  private var pendingIndex = 0

  private let lock = NSLock()
  private var runLoop: CFRunLoop?
  private var cancelled = false
  private var finished = false
  private var thread: Thread?
  private var storedReadError: Error?

  var readError: Error? {
    lock.lock()
    defer { lock.unlock() }
    return storedReadError
  }

  init(sourceFile: LockedSourceFile, offset: Int64, length: Int64) throws {
    self.sourceFile = sourceFile
    self.currentOffset = max(0, offset)
    self.remainingBytes = max(0, length)

    var boundIn: InputStream?
    var boundOut: OutputStream?
    let ringSize = max(1, min(Self.ioBufferSize, Int(min(length, Int64(Self.ioBufferSize)))))
    Stream.getBoundStreams(
      withBufferSize: ringSize,
      inputStream: &boundIn,
      outputStream: &boundOut
    )
    guard let input = boundIn, let output = boundOut else {
      throw StreamingTusUploadError.unreadableSourceFile("Could not allocate bound streams for upload chunk.")
    }
    self.inputStream = input
    self.outputStream = output
    super.init()
  }

  func start() {
    lock.lock()
    if cancelled || finished || thread != nil {
      lock.unlock()
      return
    }
    let worker = Thread { [weak self] in
      self?.runLoopEntry()
    }
    worker.name = "com.tumbleweedlabs.outpost.tus.stream-pump"
    worker.qualityOfService = .utility
    self.thread = worker
    lock.unlock()
    worker.start()
  }

  func cancel() {
    lock.lock()
    cancelled = true
    let rl = runLoop
    let alreadyFinished = finished
    lock.unlock()

    guard !alreadyFinished else { return }
    if let rl {
      CFRunLoopPerformBlock(rl, CFRunLoopMode.defaultMode.rawValue) { [weak self] in
        self?.finishOnRunLoop()
      }
      CFRunLoopWakeUp(rl)
    } else {
      lock.lock()
      let neverStarted = (thread == nil)
      if neverStarted {
        finished = true
      }
      lock.unlock()
    }
  }

  private func runLoopEntry() {
    let rl = CFRunLoopGetCurrent()
    lock.lock()
    runLoop = rl
    let alreadyCancelled = cancelled
    lock.unlock()

    if alreadyCancelled {
      finishOnRunLoop()
      return
    }

    outputStream.delegate = self
    outputStream.schedule(in: .current, forMode: .default)
    outputStream.open()
    CFRunLoopRun()
    finishOnRunLoop()
  }

  func stream(_ aStream: Stream, handle eventCode: Stream.Event) {
    guard aStream === outputStream else { return }
    switch eventCode {
    case .hasSpaceAvailable:
      pumpNextBytes()
    case .errorOccurred, .endEncountered:
      finishOnRunLoop()
    default:
      break
    }
  }

  private func pumpNextBytes() {
    lock.lock()
    let isCancelled = cancelled
    lock.unlock()
    if isCancelled {
      finishOnRunLoop()
      return
    }

    if pendingIndex >= pendingChunk.count {
      guard remainingBytes > 0 else {
        finishOnRunLoop()
        return
      }
      let toRead = Int(min(Int64(Self.ioBufferSize), remainingBytes))
      do {
        let data = try sourceFile.readSlice(at: currentOffset, maxLength: toRead)
        if data.isEmpty {
          lock.lock()
          storedReadError = StreamingTusUploadError.sourceFileChanged(
            "Unexpected EOF while streaming \(sourceFile.url.lastPathComponent) (file truncated mid-upload)."
          )
          lock.unlock()
          finishOnRunLoop()
          return
        }
        pendingChunk = data
        pendingIndex = 0
        currentOffset += Int64(data.count)
        remainingBytes -= Int64(data.count)
      } catch {
        lock.lock()
        storedReadError = error
        lock.unlock()
        finishOnRunLoop()
        return
      }
    }

    guard pendingIndex < pendingChunk.count else {
      finishOnRunLoop()
      return
    }

    let written: Int = pendingChunk.withUnsafeBytes { rawBuffer in
      guard let base = rawBuffer.baseAddress?.assumingMemoryBound(to: UInt8.self) else {
        return -1
      }
      return outputStream.write(base.advanced(by: pendingIndex), maxLength: pendingChunk.count - pendingIndex)
    }

    if written > 0 {
      pendingIndex += written
      if pendingIndex >= pendingChunk.count && remainingBytes == 0 {
        finishOnRunLoop()
      }
    } else if written < 0 {
      finishOnRunLoop()
    }
  }

  private func finishOnRunLoop() {
    lock.lock()
    if finished {
      lock.unlock()
      return
    }
    finished = true
    let rl = runLoop
    runLoop = nil
    lock.unlock()

    outputStream.delegate = nil
    outputStream.remove(from: .current, forMode: .default)
    outputStream.close()
    pendingChunk = Data()
    pendingIndex = 0
    if let rl {
      CFRunLoopStop(rl)
    }
  }

  deinit {
    cancel()
  }
}

// MARK: - Internal URLSession Delegate

private struct RawTusHTTPResponse: Sendable {
  let statusCode: Int
  let headers: [String: String]
  let body: Data

  func headerValue(_ name: String) -> String? {
    let lower = name.lowercased()
    for (k, v) in headers where k.lowercased() == lower {
      return v
    }
    return nil
  }
}

private final class TusTaskContext: @unchecked Sendable {
  let semaphore = DispatchSemaphore(value: 0)
  let lock = NSLock()
  let instanceUrl: String
  let progress: Progress?
  let progressBaseOffset: Int64
  let streamSpec: (sourceFile: LockedSourceFile, offset: Int64, length: Int64)?
  var activePump: FileSliceStreamPump?
  var pumpError: Error?
  var tlsFailureError: Error?
  var rejectedRedirectLocation: String?
  var responseBody = Data()
  var result: Result<RawTusHTTPResponse, Error>?

  init(
    instanceUrl: String,
    progress: Progress?,
    progressBaseOffset: Int64,
    streamSpec: (sourceFile: LockedSourceFile, offset: Int64, length: Int64)?
  ) {
    self.instanceUrl = instanceUrl
    self.progress = progress
    self.progressBaseOffset = progressBaseOffset
    self.streamSpec = streamSpec
  }

  func cancelPump() {
    lock.lock()
    let pump = activePump
    if let err = pump?.readError, pumpError == nil {
      pumpError = err
    }
    activePump = nil
    lock.unlock()
    pump?.cancel()
  }
}

private final class TusURLSessionDelegate: NSObject, URLSessionDataDelegate, URLSessionTaskDelegate, @unchecked Sendable {
  private static let maxResponseBodyBytes = 1024 * 1024

  private let trustDelegate: OutpostTLSTrustSessionDelegate
  private let lock = NSLock()
  private var tasks: [Int: TusTaskContext] = [:]

  init(trustDelegate: OutpostTLSTrustSessionDelegate) {
    self.trustDelegate = trustDelegate
    super.init()
  }

  func register(_ context: TusTaskContext, for task: URLSessionTask) {
    lock.lock()
    tasks[task.taskIdentifier] = context
    lock.unlock()
  }

  private func context(for task: URLSessionTask) -> TusTaskContext? {
    lock.lock()
    defer { lock.unlock() }
    return tasks[task.taskIdentifier]
  }

  private func takeContext(for task: URLSessionTask) -> TusTaskContext? {
    lock.lock()
    defer { lock.unlock() }
    return tasks.removeValue(forKey: task.taskIdentifier)
  }

  // Note: intentionally implement task-level challenge handler (NOT session-level) so
  // `URLSession` delivers the exact `URLSessionTask` and we attach any TLS rejection
  // error directly to that task's context with zero cross-task races.
  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    let ctx = context(for: task)
    trustDelegate.handleChallenge(
      challenge,
      onTrustRejected: { error in
        guard let ctx else { return }
        ctx.lock.lock()
        ctx.tlsFailureError = error
        ctx.lock.unlock()
      },
      completionHandler: completionHandler
    )
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    guard let ctx = context(for: task), let newURL = request.url else {
      completionHandler(nil)
      return
    }
    // Never follow a redirect to a foreign origin (which would leak the Bearer token).
    guard TransferHTTP.isSameOrigin(newURL, instanceUrl: ctx.instanceUrl) else {
      ctx.lock.lock()
      ctx.rejectedRedirectLocation = newURL.absoluteString
      ctx.lock.unlock()
      completionHandler(nil)
      return
    }
    completionHandler(request)
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    needNewBodyStream completionHandler: @escaping (InputStream?) -> Void
  ) {
    guard let ctx = context(for: task), let spec = ctx.streamSpec else {
      completionHandler(nil)
      return
    }
    do {
      let pump = try FileSliceStreamPump(sourceFile: spec.sourceFile, offset: spec.offset, length: spec.length)
      ctx.lock.lock()
      let old = ctx.activePump
      ctx.activePump = pump
      ctx.lock.unlock()
      old?.cancel()
      pump.start()
      completionHandler(pump.inputStream)
    } catch {
      ctx.lock.lock()
      ctx.pumpError = error
      ctx.lock.unlock()
      completionHandler(nil)
    }
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didSendBodyData bytesSent: Int64,
    totalBytesSent: Int64,
    totalBytesExpectedToSend: Int64
  ) {
    guard let ctx = context(for: task), let progress = ctx.progress else { return }
    let nextCompleted = ctx.progressBaseOffset + totalBytesSent
    if progress.totalUnitCount > 0 {
      progress.completedUnitCount = min(nextCompleted, progress.totalUnitCount)
    } else {
      progress.completedUnitCount = nextCompleted
    }
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard let ctx = context(for: dataTask) else { return }
    ctx.lock.lock()
    let remaining = Self.maxResponseBodyBytes - ctx.responseBody.count
    if remaining > 0 {
      ctx.responseBody.append(data.prefix(remaining))
    }
    ctx.lock.unlock()
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let ctx = takeContext(for: task) else { return }
    ctx.cancelPump()
    defer { ctx.semaphore.signal() }

    ctx.lock.lock()
    defer { ctx.lock.unlock() }

    if let tlsErr = ctx.tlsFailureError {
      ctx.result = .failure(tlsErr)
      return
    }
    if let pumpErr = ctx.pumpError {
      ctx.result = .failure(pumpErr)
      return
    }
    if let rejectedRedirect = ctx.rejectedRedirectLocation {
      ctx.result = .failure(StreamingTusUploadError.invalidUploadLocation(rejectedRedirect))
      return
    }
    if let error {
      ctx.result = .failure(error)
      return
    }
    guard let http = task.response as? HTTPURLResponse else {
      ctx.result = .failure(URLError(.badServerResponse))
      return
    }
    var headers: [String: String] = [:]
    for (k, v) in http.allHeaderFields {
      if let key = k as? String {
        headers[key] = String(describing: v)
      }
    }
    ctx.result = .success(
      RawTusHTTPResponse(
        statusCode: http.statusCode,
        headers: headers,
        body: ctx.responseBody
      )
    )
  }
}

// MARK: - Pure-Swift Streaming tus v1.0 Uploader

/// Dependency-free, pure-Swift streaming `tus` v1.0 uploader (`POST /api/v1/uploads`,
/// `HEAD` offset recovery, chunked `PATCH` streaming directly from disk with
/// `Upload-Offset`, `If-Match`, `Idempotency-Key`, unified custom PEM CA trust,
/// live `Progress` reporting, and cooperative task cancellation).
///
/// Requires zero `TUSKit` and zero iOS background-session dependencies.
public final class StreamingTusUploader: @unchecked Sendable {
  public static let tusVersion = "1.0.0"
  public static let defaultIdleTimeoutSeconds: TimeInterval = 60.0
  private static let maxOffsetMismatchRecoveries = 3

  private let tokenProvider: StreamingTusTokenProvider
  private let sessionFactory: OutpostURLSessionFactoring
  private let idleTimeoutSeconds: TimeInterval
  private let sessionLock = NSLock()
  private var cachedTrustConfiguration: OutpostTLSTrustConfiguration
  private var sessionDelegate: TusURLSessionDelegate
  private var session: URLSession

  public init(
    tokenProvider: StreamingTusTokenProvider,
    sessionFactory: OutpostURLSessionFactoring = OutpostURLSessionFactory(),
    idleTimeoutSeconds: TimeInterval = StreamingTusUploader.defaultIdleTimeoutSeconds
  ) {
    self.tokenProvider = tokenProvider
    self.sessionFactory = sessionFactory
    self.idleTimeoutSeconds = idleTimeoutSeconds
    let initialTrust = sessionFactory.trustConfiguration
    self.cachedTrustConfiguration = initialTrust
    let delegate = TusURLSessionDelegate(
      trustDelegate: OutpostTLSTrustSessionDelegate(trustConfiguration: initialTrust)
    )
    self.sessionDelegate = delegate
    self.session = sessionFactory.makeSession(
      options: OutpostURLSessionOptions(
        timeoutIntervalForRequest: idleTimeoutSeconds,
        timeoutIntervalForResource: nil
      ),
      delegate: delegate,
      delegateQueue: nil
    )
  }

  deinit {
    sessionLock.lock()
    let current = session
    sessionLock.unlock()
    current.finishTasksAndInvalidate()
  }

  private func activeSessionAndDelegate() -> (URLSession, TusURLSessionDelegate) {
    let latestTrust = sessionFactory.trustConfiguration
    var staleSession: URLSession?
    let pair: (URLSession, TusURLSessionDelegate) = {
      sessionLock.lock()
      defer { sessionLock.unlock() }
      if cachedTrustConfiguration == latestTrust {
        return (session, sessionDelegate)
      }
      staleSession = session
      let nextDelegate = TusURLSessionDelegate(
        trustDelegate: OutpostTLSTrustSessionDelegate(trustConfiguration: latestTrust)
      )
      let nextSession = sessionFactory.makeSession(
        options: OutpostURLSessionOptions(
          timeoutIntervalForRequest: idleTimeoutSeconds,
          timeoutIntervalForResource: nil
        ),
        delegate: nextDelegate,
        delegateQueue: nil
      )
      self.cachedTrustConfiguration = latestTrust
      self.sessionDelegate = nextDelegate
      self.session = nextSession
      return (nextSession, nextDelegate)
    }()
    staleSession?.finishTasksAndInvalidate()
    return pair
  }

  /// Uploads a file from disk via `tus` v1.0.
  ///
  /// - Parameters:
  ///   - request: Upload parameters, optional `resumeUploadURL`, preconditions, and headers.
  ///   - progress: Optional `Progress` instance updated live with bytes uploaded and observed for cancellation.
  ///   - onSessionCreated: Optional callback invoked immediately when a `tus` session URL is established.
  public func upload(
    _ request: StreamingTusUploadRequest,
    progress: Progress? = nil,
    onSessionCreated: (@Sendable (URL) -> Void)? = nil
  ) throws -> StreamingTusUploadResult {
    guard let uploadsEndpoint = TransferHTTP.uploadsEndpoint(instanceUrl: request.instanceUrl) else {
      throw StreamingTusUploadError.invalidInstanceURL(request.instanceUrl)
    }

    let sourceFile = try LockedSourceFile(url: request.sourceURL)
    let totalBytes = sourceFile.snapshot.size

    if let progress {
      progress.totalUnitCount = totalBytes
      progress.completedUnitCount = 0
    }

    try checkCancelled(progress)

    var didRecreateExpiredSession = false
    var currentIdempotencyKey = request.idempotencyKey
    var uploadURL: URL
    var offset: Int64 = 0

    if let existingURL = request.resumeUploadURL {
      guard TransferHTTP.isSameOrigin(existingURL, instanceUrl: request.instanceUrl) else {
        throw StreamingTusUploadError.invalidUploadLocation(existingURL.absoluteString)
      }
      switch try probeSessionViaHead(
        instanceUrl: request.instanceUrl,
        uploadURL: existingURL,
        totalBytes: totalBytes,
        additionalHeaders: request.additionalHeaders,
        progress: progress
      ) {
      case .completed(let result):
        progress?.completedUnitCount = totalBytes
        return result
      case .offset(let serverOffset):
        uploadURL = existingURL
        offset = serverOffset
        progress?.completedUnitCount = offset
      case .expired:
        didRecreateExpiredSession = true
        if currentIdempotencyKey != nil {
          currentIdempotencyKey = UUID().uuidString.lowercased()
        }
        let created = try createOrRecoverSession(
          uploadsEndpoint: uploadsEndpoint,
          request: request,
          totalBytes: totalBytes,
          idempotencyKey: &currentIdempotencyKey,
          didRecreateExpiredSession: &didRecreateExpiredSession,
          progress: progress,
          onSessionCreated: onSessionCreated
        )
        switch created {
        case .completed(let result):
          progress?.completedUnitCount = totalBytes
          return result
        case .active(let url, let initialOffset):
          uploadURL = url
          offset = initialOffset
          progress?.completedUnitCount = offset
        }
      }
    } else {
      let created = try createOrRecoverSession(
        uploadsEndpoint: uploadsEndpoint,
        request: request,
        totalBytes: totalBytes,
        idempotencyKey: &currentIdempotencyKey,
        didRecreateExpiredSession: &didRecreateExpiredSession,
        progress: progress,
        onSessionCreated: onSessionCreated
      )
      switch created {
      case .completed(let result):
        progress?.completedUnitCount = totalBytes
        return result
      case .active(let url, let initialOffset):
        uploadURL = url
        offset = initialOffset
        progress?.completedUnitCount = offset
      }
    }

    var mismatchRecoveries = 0
    var sentEmptyZeroBytePatch = false

    while offset < totalBytes || (totalBytes == 0 && !sentEmptyZeroBytePatch) {
      try checkCancelled(progress)
      try sourceFile.verifyUnchanged()

      let chunkLength = totalBytes == 0 ? 0 : min(Int64(request.chunkSizeBytes), totalBytes - offset)

      let response = try performAuthenticatedRequest(
        instanceUrl: request.instanceUrl,
        method: "PATCH",
        url: uploadURL,
        headers: patchHeaders(
          offset: offset,
          contentLength: chunkLength,
          additionalHeaders: request.additionalHeaders
        ),
        streamSpec: chunkLength > 0 ? (sourceFile, offset, chunkLength) : nil,
        progress: progress,
        progressBaseOffset: offset,
        uploadURLForError: uploadURL
      )

      if (200...299).contains(response.statusCode) {
        if totalBytes == 0 {
          sentEmptyZeroBytePatch = true
        }
        guard let offsetHeader = response.headerValue("Upload-Offset"),
              let nextOffset = Int64(offsetHeader.trimmingCharacters(in: .whitespacesAndNewlines)),
              nextOffset >= 0,
              nextOffset <= totalBytes else {
          throw StreamingTusUploadError.invalidServerResponse(
            "tus PATCH response contained missing or out-of-range Upload-Offset header.",
            uploadURL: uploadURL
          )
        }
        if totalBytes > 0 && nextOffset <= offset {
          throw StreamingTusUploadError.invalidServerResponse(
            "tus PATCH did not advance Upload-Offset (remained at \(nextOffset)).",
            uploadURL: uploadURL
          )
        }
        offset = nextOffset
        progress?.completedUnitCount = min(offset, totalBytes)

        if offset >= totalBytes {
          let itemId = response.headerValue("X-Outpost-Item-Id")?.trimmingCharacters(in: .whitespacesAndNewlines)
          let etag = response.headerValue("ETag") ?? response.headerValue("X-Outpost-Write-ETag")
          if let itemId, !itemId.isEmpty {
            return StreamingTusUploadResult(
              itemId: itemId,
              etag: etag,
              uploadURL: uploadURL,
              bytesUploaded: totalBytes
            )
          }
          // Fallback: query HEAD to confirm committed item ID and ETag.
          if case .completed(let result) = try probeSessionViaHead(
            instanceUrl: request.instanceUrl,
            uploadURL: uploadURL,
            totalBytes: totalBytes,
            additionalHeaders: request.additionalHeaders,
            progress: progress
          ) {
            return result
          }
          throw StreamingTusUploadError.invalidServerResponse(
            "tus upload reached Upload-Length without X-Outpost-Item-Id.",
            uploadURL: uploadURL
          )
        }
        continue
      }

      if response.statusCode == 409 {
        let info = TransferHTTP.errorInfo(status: response.statusCode, body: response.body, fallbackCode: "upload_failed")
        if info.code == "upload_offset_mismatch", mismatchRecoveries < Self.maxOffsetMismatchRecoveries {
          mismatchRecoveries += 1
          switch try probeSessionViaHead(
            instanceUrl: request.instanceUrl,
            uploadURL: uploadURL,
            totalBytes: totalBytes,
            additionalHeaders: request.additionalHeaders,
            progress: progress
          ) {
          case .completed(let result):
            progress?.completedUnitCount = totalBytes
            return result
          case .offset(let serverOffset):
            offset = serverOffset
            progress?.completedUnitCount = min(offset, totalBytes)
            continue
          case .expired:
            guard !didRecreateExpiredSession else {
              throw StreamingTusUploadError.httpError(info, uploadURL: uploadURL)
            }
            didRecreateExpiredSession = true
            if currentIdempotencyKey != nil {
              currentIdempotencyKey = UUID().uuidString.lowercased()
            }
            let recreated = try createOrRecoverSession(
              uploadsEndpoint: uploadsEndpoint,
              request: request,
              totalBytes: totalBytes,
              idempotencyKey: &currentIdempotencyKey,
              didRecreateExpiredSession: &didRecreateExpiredSession,
              progress: progress,
              onSessionCreated: onSessionCreated
            )
            switch recreated {
            case .completed(let result):
              progress?.completedUnitCount = totalBytes
              return result
            case .active(let newURL, let initialOffset):
              uploadURL = newURL
              offset = initialOffset
              progress?.completedUnitCount = offset
              continue
            }
          }
        }
        throw StreamingTusUploadError.httpError(info, uploadURL: uploadURL)
      }

      if (response.statusCode == 404 || response.statusCode == 410), !didRecreateExpiredSession {
        didRecreateExpiredSession = true
        if currentIdempotencyKey != nil {
          currentIdempotencyKey = UUID().uuidString.lowercased()
        }
        let recreated = try createOrRecoverSession(
          uploadsEndpoint: uploadsEndpoint,
          request: request,
          totalBytes: totalBytes,
          idempotencyKey: &currentIdempotencyKey,
          didRecreateExpiredSession: &didRecreateExpiredSession,
          progress: progress,
          onSessionCreated: onSessionCreated
        )
        switch recreated {
        case .completed(let result):
          progress?.completedUnitCount = totalBytes
          return result
        case .active(let newURL, let initialOffset):
          uploadURL = newURL
          offset = initialOffset
          progress?.completedUnitCount = offset
          continue
        }
      }

      throw mapErrorResponse(response, uploadURL: uploadURL)
    }

    throw StreamingTusUploadError.invalidServerResponse(
      "tus upload loop ended without committing item.",
      uploadURL: uploadURL
    )
  }

  /// Terminates a server-side `tus` upload session via `DELETE <uploadURL>` after verifying same-origin.
  public func cancelUploadSession(
    uploadURL: URL,
    instanceUrl: String,
    additionalHeaders: [String: String] = [:]
  ) throws {
    guard TransferHTTP.isSameOrigin(uploadURL, instanceUrl: instanceUrl) else {
      throw StreamingTusUploadError.invalidUploadLocation(uploadURL.absoluteString)
    }
    var headers = additionalHeaders
    headers["Tus-Resumable"] = Self.tusVersion
    let response = try performAuthenticatedRequest(
      instanceUrl: instanceUrl,
      method: "DELETE",
      url: uploadURL,
      headers: headers,
      streamSpec: nil,
      progress: nil,
      progressBaseOffset: 0,
      uploadURLForError: uploadURL
    )
    if (200...299).contains(response.statusCode) || response.statusCode == 404 || response.statusCode == 410 {
      return
    }
    throw mapErrorResponse(response, uploadURL: uploadURL)
  }

  // MARK: - Private Session & Protocol Helpers

  private enum HeadProbeOutcome {
    case completed(StreamingTusUploadResult)
    case offset(Int64)
    case expired
  }

  private enum CreateOutcome {
    case completed(StreamingTusUploadResult)
    case active(url: URL, offset: Int64)
  }

  private func createOrRecoverSession(
    uploadsEndpoint: URL,
    request: StreamingTusUploadRequest,
    totalBytes: Int64,
    idempotencyKey: inout String?,
    didRecreateExpiredSession: inout Bool,
    progress: Progress?,
    onSessionCreated: (@Sendable (URL) -> Void)?
  ) throws -> CreateOutcome {
    var headers = request.additionalHeaders
    headers["Tus-Resumable"] = Self.tusVersion
    headers["Upload-Length"] = String(totalBytes)
    headers["Upload-Metadata"] = Self.encodeUploadMetadata(
      fileName: request.fileName,
      parentId: request.parentId,
      collision: request.collision
    )
    if let ifMatch = request.ifMatch?.trimmingCharacters(in: .whitespacesAndNewlines), !ifMatch.isEmpty {
      headers["If-Match"] = ifMatch
    }
    if let key = idempotencyKey?.trimmingCharacters(in: .whitespacesAndNewlines), !key.isEmpty {
      headers["Idempotency-Key"] = key
    }

    let response = try performAuthenticatedRequest(
      instanceUrl: request.instanceUrl,
      method: "POST",
      url: uploadsEndpoint,
      headers: headers,
      streamSpec: nil,
      progress: progress,
      progressBaseOffset: 0,
      uploadURLForError: nil
    )

    guard (200...299).contains(response.statusCode) else {
      throw mapErrorResponse(response, uploadURL: nil)
    }

    guard let rawLocation = response.headerValue("Location")?.trimmingCharacters(in: .whitespacesAndNewlines),
          !rawLocation.isEmpty,
          let resolvedURL = URL(string: rawLocation, relativeTo: uploadsEndpoint)?.absoluteURL else {
      throw StreamingTusUploadError.invalidServerResponse(
        "tus POST /api/v1/uploads response missing Location header.",
        uploadURL: nil
      )
    }

    guard TransferHTTP.isSameOrigin(resolvedURL, instanceUrl: request.instanceUrl) else {
      throw StreamingTusUploadError.invalidUploadLocation(resolvedURL.absoluteString)
    }

    if let rawOffset = response.headerValue("Upload-Offset")?.trimmingCharacters(in: .whitespacesAndNewlines) {
      guard let parsedOffset = Int64(rawOffset), parsedOffset >= 0, parsedOffset <= totalBytes else {
        throw StreamingTusUploadError.invalidServerResponse(
          "tus POST response contained out-of-range Upload-Offset header.",
          uploadURL: resolvedURL
        )
      }
      onSessionCreated?(resolvedURL)
      return .active(url: resolvedURL, offset: parsedOffset)
    }

    // Replayed `Idempotency-Key` POST responses omit `Upload-Offset`; query `HEAD` to
    // recover the persisted server offset (or detect an already-committed or deleted session).
    switch try probeSessionViaHead(
      instanceUrl: request.instanceUrl,
      uploadURL: resolvedURL,
      totalBytes: totalBytes,
      additionalHeaders: request.additionalHeaders,
      progress: progress
    ) {
    case .completed(let result):
      onSessionCreated?(resolvedURL)
      return .completed(result)
    case .offset(let serverOffset):
      onSessionCreated?(resolvedURL)
      return .active(url: resolvedURL, offset: serverOffset)
    case .expired:
      // The server can delete a failed session (e.g. ErrPartialMutation) while keeping its
      // 24-hour idempotency replay record. Rotate Idempotency-Key once to start a live session.
      guard !didRecreateExpiredSession else {
        throw StreamingTusUploadError.invalidServerResponse(
          "Newly created tus upload session was not found on HEAD.",
          uploadURL: resolvedURL
        )
      }
      didRecreateExpiredSession = true
      if idempotencyKey != nil {
        idempotencyKey = UUID().uuidString.lowercased()
      }
      return try createOrRecoverSession(
        uploadsEndpoint: uploadsEndpoint,
        request: request,
        totalBytes: totalBytes,
        idempotencyKey: &idempotencyKey,
        didRecreateExpiredSession: &didRecreateExpiredSession,
        progress: progress,
        onSessionCreated: onSessionCreated
      )
    }
  }

  private func probeSessionViaHead(
    instanceUrl: String,
    uploadURL: URL,
    totalBytes: Int64,
    additionalHeaders: [String: String],
    progress: Progress?
  ) throws -> HeadProbeOutcome {
    var headers = additionalHeaders
    headers["Tus-Resumable"] = Self.tusVersion

    let response = try performAuthenticatedRequest(
      instanceUrl: instanceUrl,
      method: "HEAD",
      url: uploadURL,
      headers: headers,
      streamSpec: nil,
      progress: progress,
      progressBaseOffset: 0,
      uploadURLForError: uploadURL
    )

    if response.statusCode == 404 || response.statusCode == 410 {
      return .expired
    }
    guard (200...299).contains(response.statusCode) else {
      throw mapErrorResponse(response, uploadURL: uploadURL)
    }

    guard let rawOffset = response.headerValue("Upload-Offset")?.trimmingCharacters(in: .whitespacesAndNewlines),
          let serverOffset = Int64(rawOffset),
          serverOffset >= 0,
          serverOffset <= totalBytes else {
      throw StreamingTusUploadError.invalidServerResponse(
        "tus HEAD response contained missing or out-of-range Upload-Offset.",
        uploadURL: uploadURL
      )
    }

    if let rawLength = response.headerValue("Upload-Length")?.trimmingCharacters(in: .whitespacesAndNewlines),
       let serverLength = Int64(rawLength),
       serverLength != totalBytes {
      throw StreamingTusUploadError.invalidServerResponse(
        "tus HEAD Upload-Length (\(serverLength)) does not match local file size (\(totalBytes)).",
        uploadURL: uploadURL
      )
    }

    let itemId = response.headerValue("X-Outpost-Item-Id")?.trimmingCharacters(in: .whitespacesAndNewlines)
    let etag = response.headerValue("ETag") ?? response.headerValue("X-Outpost-Write-ETag")
    if serverOffset == totalBytes, let itemId, !itemId.isEmpty {
      return .completed(
        StreamingTusUploadResult(
          itemId: itemId,
          etag: etag,
          uploadURL: uploadURL,
          bytesUploaded: totalBytes
        )
      )
    }

    return .offset(serverOffset)
  }

  private func patchHeaders(
    offset: Int64,
    contentLength: Int64,
    additionalHeaders: [String: String]
  ) -> [String: String] {
    var headers = additionalHeaders
    headers["Tus-Resumable"] = Self.tusVersion
    headers["Content-Type"] = "application/offset+octet-stream"
    headers["Upload-Offset"] = String(offset)
    headers["Content-Length"] = String(contentLength)
    return headers
  }

  private func performAuthenticatedRequest(
    instanceUrl: String,
    method: String,
    url: URL,
    headers: [String: String],
    streamSpec: (sourceFile: LockedSourceFile, offset: Int64, length: Int64)?,
    progress: Progress?,
    progressBaseOffset: Int64,
    uploadURLForError: URL?
  ) throws -> RawTusHTTPResponse {
    try checkCancelled(progress)

    let firstToken: String
    do {
      guard let token = try tokenProvider.accessToken(
        forInstanceUrl: instanceUrl,
        forceRefresh: false,
        staleAccessToken: nil
      ), !token.isEmpty else {
        throw StreamingTusUploadError.unauthenticated
      }
      firstToken = token
    } catch let error as StreamingTusUploadError {
      throw error
    } catch {
      throw StreamingTusUploadError.networkError(message: error.localizedDescription, uploadURL: uploadURLForError)
    }

    let first = try executeSingleRequest(
      instanceUrl: instanceUrl,
      method: method,
      url: url,
      headers: headers,
      accessToken: firstToken,
      streamSpec: streamSpec,
      progress: progress,
      progressBaseOffset: progressBaseOffset,
      uploadURLForError: uploadURLForError
    )
    if first.statusCode != 401 {
      return first
    }

    try checkCancelled(progress)

    let refreshedToken: String
    do {
      guard let token = try tokenProvider.accessToken(
        forInstanceUrl: instanceUrl,
        forceRefresh: true,
        staleAccessToken: firstToken
      ), !token.isEmpty else {
        throw StreamingTusUploadError.unauthenticated
      }
      refreshedToken = token
    } catch let error as StreamingTusUploadError {
      throw error
    } catch {
      throw StreamingTusUploadError.networkError(message: error.localizedDescription, uploadURL: uploadURLForError)
    }

    let second = try executeSingleRequest(
      instanceUrl: instanceUrl,
      method: method,
      url: url,
      headers: headers,
      accessToken: refreshedToken,
      streamSpec: streamSpec,
      progress: progress,
      progressBaseOffset: progressBaseOffset,
      uploadURLForError: uploadURLForError
    )
    if second.statusCode == 401 {
      throw StreamingTusUploadError.unauthenticated
    }
    return second
  }

  private func executeSingleRequest(
    instanceUrl: String,
    method: String,
    url: URL,
    headers: [String: String],
    accessToken: String,
    streamSpec: (sourceFile: LockedSourceFile, offset: Int64, length: Int64)?,
    progress: Progress?,
    progressBaseOffset: Int64,
    uploadURLForError: URL?
  ) throws -> RawTusHTTPResponse {
    try checkCancelled(progress)

    var urlRequest = URLRequest(url: url)
    urlRequest.httpMethod = method
    urlRequest.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
    for (name, value) in headers {
      urlRequest.setValue(value, forHTTPHeaderField: name)
    }

    let taskContext = TusTaskContext(
      instanceUrl: instanceUrl,
      progress: streamSpec != nil ? progress : nil,
      progressBaseOffset: progressBaseOffset,
      streamSpec: streamSpec
    )

    let (activeSession, activeDelegate) = activeSessionAndDelegate()
    let task: URLSessionTask
    if streamSpec != nil {
      task = activeSession.uploadTask(withStreamedRequest: urlRequest)
    } else {
      task = activeSession.dataTask(with: urlRequest)
    }
    activeDelegate.register(taskContext, for: task)

    let previousCancelHandler = progress?.cancellationHandler
    if let progress {
      progress.cancellationHandler = { [weak task, weak taskContext] in
        taskContext?.cancelPump()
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
      taskContext.cancelPump()
      task.cancel()
    }
    taskContext.semaphore.wait()

    taskContext.lock.lock()
    let result = taskContext.result
    taskContext.lock.unlock()

    switch result {
    case .success(let response):
      return response
    case .failure(let error):
      if let tusErr = error as? StreamingTusUploadError {
        throw tusErr
      }
      if Self.isTLSError(error) {
        throw StreamingTusUploadError.tlsError(error.localizedDescription)
      }
      if progress?.isCancelled == true {
        throw StreamingTusUploadError.cancelled
      }
      if let urlError = error as? URLError, urlError.code == .cancelled {
        // Non-user cancellation (not driven by `progress.cancel()`): surface as network error,
        // never silently masquerading as user cancellation.
        throw StreamingTusUploadError.networkError(
          message: urlError.localizedDescription,
          uploadURL: uploadURLForError
        )
      }
      throw StreamingTusUploadError.networkError(
        message: error.localizedDescription,
        uploadURL: uploadURLForError
      )
    case .none:
      throw StreamingTusUploadError.networkError(
        message: "Upload request completed without a response.",
        uploadURL: uploadURLForError
      )
    }
  }

  private static func isTLSError(_ error: Error) -> Bool {
    let nsError = error as NSError
    if nsError.domain == NSURLErrorDomain {
      let tlsCodes: Set<Int> = [
        NSURLErrorSecureConnectionFailed,
        NSURLErrorServerCertificateHasBadDate,
        NSURLErrorServerCertificateUntrusted,
        NSURLErrorServerCertificateHasUnknownRoot,
        NSURLErrorServerCertificateNotYetValid,
        NSURLErrorClientCertificateRejected,
        NSURLErrorClientCertificateRequired,
      ]
      return tlsCodes.contains(nsError.code)
    }
    if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? Error {
      return isTLSError(underlying)
    }
    return false
  }

  private func mapErrorResponse(_ response: RawTusHTTPResponse, uploadURL: URL?) -> StreamingTusUploadError {
    let info = TransferHTTP.errorInfo(
      status: response.statusCode,
      body: response.body,
      fallbackCode: "upload_failed",
      etagHeader: response.headerValue("ETag")
    )
    if response.statusCode == 401 {
      return .unauthenticated
    }
    if response.statusCode == 426 {
      return .appTooOld(message: info.message)
    }
    if response.statusCode == 412 && info.code == "version_conflict" {
      let json = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
      let currentETag = (json?["current_etag"] as? String)
        ?? (json?["etag"] as? String)
        ?? response.headerValue("ETag")
      return .versionConflict(currentETag: currentETag)
    }
    return .httpError(info, uploadURL: uploadURL)
  }

  private func checkCancelled(_ progress: Progress?) throws {
    if progress?.isCancelled == true {
      throw StreamingTusUploadError.cancelled
    }
  }

  public static func encodeUploadMetadata(
    fileName: String,
    parentId: String?,
    collision: String?
  ) -> String {
    var parts: [String] = [
      "filename \(Data(fileName.utf8).base64EncodedString())",
    ]
    if let parentId = parentId?.trimmingCharacters(in: .whitespacesAndNewlines), !parentId.isEmpty {
      parts.append("parent_id \(Data(parentId.utf8).base64EncodedString())")
    }
    if let collision = collision?.trimmingCharacters(in: .whitespacesAndNewlines), !collision.isEmpty {
      parts.append("collision \(Data(collision.utf8).base64EncodedString())")
    }
    return parts.joined(separator: ",")
  }
}
