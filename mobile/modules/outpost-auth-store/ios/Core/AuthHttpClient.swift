import Foundation

public struct AuthHttpResponse: Equatable, Sendable {
  public let statusCode: Int
  public let body: Data

  public init(statusCode: Int, body: Data) {
    self.statusCode = statusCode
    self.body = body
  }
}

/// Thread-safe cooperative cancellation token used to abort an in-flight token
/// refresh HTTP request immediately when iOS signals background-activity expiration,
/// ensuring the App Group `flock` is always released before suspension (`0xdead10cc`).
public final class RefreshCancelToken: @unchecked Sendable {
  private let lock = NSLock()
  private var cancelled = false
  private var handlers: [@Sendable () -> Void] = []

  public init() {}

  public var isCancelled: Bool {
    lock.lock()
    defer { lock.unlock() }
    return cancelled
  }

  public func onCancel(_ handler: @escaping @Sendable () -> Void) {
    let runImmediately: Bool
    lock.lock()
    if cancelled {
      runImmediately = true
    } else {
      handlers.append(handler)
      runImmediately = false
    }
    lock.unlock()
    if runImmediately {
      handler()
    }
  }

  public func cancel() {
    let toRun: [@Sendable () -> Void]
    lock.lock()
    if cancelled {
      toRun = []
    } else {
      cancelled = true
      toRun = handlers
      handlers.removeAll()
    }
    lock.unlock()
    for handler in toRun {
      handler()
    }
  }
}

/// Wraps locked cross-process refresh work in an iOS expiring-activity assertion
/// (`ProcessInfo.performExpiringActivity`) so the OS grants background completion
/// time while `flock` is held and fires `cancelToken.cancel()` before suspension.
public protocol BackgroundActivityGuard: Sendable {
  func perform<T: Sendable>(
    reason: String,
    _ body: @escaping @Sendable (RefreshCancelToken) -> T
  ) -> T
}

public struct ProcessInfoExpiringActivityGuard: BackgroundActivityGuard {
  public init() {}

  public func perform<T: Sendable>(
    reason: String,
    _ body: @escaping @Sendable (RefreshCancelToken) -> T
  ) -> T {
    #if os(iOS)
    let cancelToken = RefreshCancelToken()
    let started = DispatchSemaphore(value: 0)
    let finished = DispatchSemaphore(value: 0)
    let box = GuardResultBox<T>()

    // performExpiringActivity runs the closure on an OS-managed queue with a
    // process assertion; if the OS needs to suspend the process before completion,
    // it invokes the closure a second time with expired == true so we cancel the
    // in-flight HTTP task and unwind the App Group flock cleanly.
    ProcessInfo.processInfo.performExpiringActivity(withReason: reason) { expired in
      if expired {
        cancelToken.cancel()
        return
      }
      started.signal()
      box.value = body(cancelToken)
      finished.signal()
    }

    started.wait()
    finished.wait()
    return box.value!
    #else
    return body(RefreshCancelToken())
    #endif
  }
}

private final class GuardResultBox<T>: @unchecked Sendable {
  var value: T?
}

public protocol AuthHttpClient: Sendable {
  func postForm(
    url: URL,
    headers: [String: String],
    formFields: [(String, String)],
    cancelToken: RefreshCancelToken?
  ) throws -> AuthHttpResponse
}

public extension AuthHttpClient {
  func postForm(
    url: URL,
    headers: [String: String],
    formFields: [(String, String)]
  ) throws -> AuthHttpResponse {
    try postForm(url: url, headers: headers, formFields: formFields, cancelToken: nil)
  }
}

public enum FormURLEncoder {
  // RFC 3986 unreserved characters allowed unencoded in x-www-form-urlencoded.
  private static let unreserved = CharacterSet(
    charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
  )

  public static func encode(_ fields: [(String, String)]) -> String {
    fields.map { key, value in
      "\(escape(key))=\(escape(value))"
    }.joined(separator: "&")
  }

  private static func escape(_ value: String) -> String {
    value.addingPercentEncoding(withAllowedCharacters: unreserved) ?? value
  }
}

private final class SyncResponseBox: @unchecked Sendable {
  var result: Result<AuthHttpResponse, Error>?
}

/// Ephemeral URLSession HTTP client (no shared cache or cookies) for OAuth token refresh.
/// Request/resource timeouts stay well below iOS's background execution budget so an
/// expiring-activity assertion always completes or cancels before `0xdead10cc`.
public final class URLSessionAuthHttpClient: AuthHttpClient, @unchecked Sendable {
  public static let defaultRequestTimeoutSeconds: TimeInterval = 10
  public static let defaultResourceTimeoutSeconds: TimeInterval = 15

  public let sessionFactory: OutpostURLSessionFactoring?
  private let session: URLSession
  private let trustDelegate: OutpostTLSTrustSessionDelegate?
  private let ownsSession: Bool

  public init(session: URLSession? = nil) {
    if let session {
      self.sessionFactory = nil
      self.session = session
      self.trustDelegate = nil
      self.ownsSession = false
    } else {
      let factory = OutpostURLSessionFactory()
      let delegate = factory.makeTrustDelegate()
      self.sessionFactory = factory
      self.trustDelegate = delegate
      self.session = factory.makeSession(
        options: OutpostURLSessionOptions(
          timeoutIntervalForRequest: Self.defaultRequestTimeoutSeconds,
          timeoutIntervalForResource: Self.defaultResourceTimeoutSeconds
        ),
        delegate: delegate,
        delegateQueue: nil
      )
      self.ownsSession = true
    }
  }

  public init(
    sessionFactory: OutpostURLSessionFactoring,
    requestTimeoutSeconds: TimeInterval = URLSessionAuthHttpClient.defaultRequestTimeoutSeconds,
    resourceTimeoutSeconds: TimeInterval = URLSessionAuthHttpClient.defaultResourceTimeoutSeconds
  ) {
    let delegate = sessionFactory.makeTrustDelegate()
    self.sessionFactory = sessionFactory
    self.trustDelegate = delegate
    self.session = sessionFactory.makeSession(
      options: OutpostURLSessionOptions(
        timeoutIntervalForRequest: requestTimeoutSeconds,
        timeoutIntervalForResource: resourceTimeoutSeconds
      ),
      delegate: delegate,
      delegateQueue: nil
    )
    self.ownsSession = true
  }

  deinit {
    if ownsSession {
      session.finishTasksAndInvalidate()
    }
  }

  public func postForm(
    url: URL,
    headers: [String: String],
    formFields: [(String, String)],
    cancelToken: RefreshCancelToken?
  ) throws -> AuthHttpResponse {
    if cancelToken?.isCancelled == true {
      throw URLError(.cancelled)
    }

    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    for (name, value) in headers {
      request.setValue(value, forHTTPHeaderField: name)
    }
    request.httpBody = Data(FormURLEncoder.encode(formFields).utf8)

    let semaphore = DispatchSemaphore(value: 0)
    let box = SyncResponseBox()
    let host = url.host ?? ""
    let port = url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80)

    let task = session.dataTask(with: request) { [trustDelegate] data, response, error in
      if let error {
        if cancelToken?.isCancelled != true,
           let urlError = error as? URLError,
           urlError.code == .cancelled,
           let tlsFailure = trustDelegate?.consumeTrustFailure(forHost: host, port: port) {
          box.result = .failure(tlsFailure)
        } else {
          box.result = .failure(error)
        }
      } else if let httpResponse = response as? HTTPURLResponse {
        box.result = .success(AuthHttpResponse(statusCode: httpResponse.statusCode, body: data ?? Data()))
      } else {
        box.result = .failure(URLError(.badServerResponse))
      }
      semaphore.signal()
    }
    cancelToken?.onCancel {
      task.cancel()
    }
    task.resume()
    semaphore.wait()

    switch box.result {
    case .success(let response):
      return response
    case .failure(let error):
      throw error
    case .none:
      throw URLError(.unknown)
    }
  }
}
