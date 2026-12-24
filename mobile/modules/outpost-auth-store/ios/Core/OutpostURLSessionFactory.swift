import Foundation
import Security

/// Errors raised when loading or parsing custom PEM CA certificates for TLS verification.
public enum OutpostTLSTrustError: Error, Equatable, LocalizedError, Sendable {
  case unreadablePEMData
  case noCertificatesFound
  case invalidPEMCertificate

  public var errorDescription: String? {
    switch self {
    case .unreadablePEMData:
      return "Could not decode custom CA certificate data as UTF-8 PEM."
    case .noCertificatesFound:
      return "Custom CA certificate PEM contains no CERTIFICATE blocks."
    case .invalidPEMCertificate:
      return "Custom CA certificate PEM contains an invalid X.509 certificate."
    }
  }
}

/// Immutable TLS trust configuration shared across Outpost Swift `URLSession`s.
///
/// Trusts the OS root store plus zero or more additional PEM CA anchor certificates.
/// Never disables TLS certificate validation or hostname verification.
public struct OutpostTLSTrustConfiguration: Equatable, Sendable {
  public static let systemDefault = OutpostTLSTrustConfiguration(validatedDERCertificates: [])

  /// Validated DER-encoded X.509 CA certificates.
  public let additionalAnchorCertificatesDER: [Data]

  public var hasCustomAnchors: Bool {
    !additionalAnchorCertificatesDER.isEmpty
  }

  private init(validatedDERCertificates: [Data]) {
    self.additionalAnchorCertificatesDER = validatedDERCertificates
  }

  public init(derCertificates: [Data]) throws {
    for der in derCertificates {
      guard SecCertificateCreateWithData(nil, der as CFData) != nil else {
        throw OutpostTLSTrustError.invalidPEMCertificate
      }
    }
    self.additionalAnchorCertificatesDER = derCertificates
  }

  public init(pemString: String) throws {
    let derList = try Self.parsePEMCertificates(from: pemString)
    self.additionalAnchorCertificatesDER = derList
  }

  public init(pemData: Data) throws {
    guard let text = String(data: pemData, encoding: .utf8) else {
      throw OutpostTLSTrustError.unreadablePEMData
    }
    try self.init(pemString: text)
  }

  public init(pemFileURL: URL) throws {
    let data = try Data(contentsOf: pemFileURL)
    try self.init(pemData: data)
  }

  public func makeSecCertificates() -> [SecCertificate] {
    additionalAnchorCertificatesDER.compactMap { SecCertificateCreateWithData(nil, $0 as CFData) }
  }

  private static func parsePEMCertificates(from pem: String) throws -> [Data] {
    let beginMarker = "-----BEGIN CERTIFICATE-----"
    let endMarker = "-----END CERTIFICATE-----"

    var results: [Data] = []
    var searchStart = pem.startIndex
    while let beginRange = pem.range(of: beginMarker, range: searchStart..<pem.endIndex) {
      guard let endRange = pem.range(of: endMarker, range: beginRange.upperBound..<pem.endIndex) else {
        throw OutpostTLSTrustError.invalidPEMCertificate
      }
      let rawBody = pem[beginRange.upperBound..<endRange.lowerBound]
      let base64 = rawBody.components(separatedBy: .whitespacesAndNewlines).joined()
      guard !base64.isEmpty,
            let der = Data(base64Encoded: base64),
            SecCertificateCreateWithData(nil, der as CFData) != nil else {
        throw OutpostTLSTrustError.invalidPEMCertificate
      }
      results.append(der)
      searchStart = endRange.upperBound
    }

    guard !results.isEmpty else {
      throw OutpostTLSTrustError.noCertificatesFound
    }
    return results
  }
}

/// Shared `URLSessionDelegate` enforcing OS root trust plus optional custom PEM CA
/// anchors via `SecTrustSetAnchorCertificates` paired with
/// `SecTrustSetAnchorCertificatesOnly(trust, false)` so publicly trusted hosts
/// (e.g. GitHub Releases) remain trusted alongside private PKIs.
///
/// Never disables TLS certificate or hostname verification.
public final class OutpostTLSTrustSessionDelegate: NSObject, URLSessionDelegate, @unchecked Sendable {
  public let trustConfiguration: OutpostTLSTrustConfiguration
  private let anchorCertificates: [SecCertificate]

  private let trustFailureLock = NSLock()
  private var lastTrustFailuresByHostPort: [String: Error] = [:]

  public init(trustConfiguration: OutpostTLSTrustConfiguration = .systemDefault) {
    self.trustConfiguration = trustConfiguration
    self.anchorCertificates = trustConfiguration.makeSecCertificates()
    super.init()
  }

  /// Configures custom anchor certificates on `trust` while keeping the OS built-in
  /// root store enabled (`SecTrustSetAnchorCertificatesOnly(trust, false)`).
  public func applyTrustAnchors(to trust: SecTrust) -> OSStatus {
    guard !anchorCertificates.isEmpty else {
      return errSecSuccess
    }
    let setAnchorsStatus = SecTrustSetAnchorCertificates(trust, anchorCertificates as CFArray)
    guard setAnchorsStatus == errSecSuccess else {
      return setAnchorsStatus
    }
    return SecTrustSetAnchorCertificatesOnly(trust, false)
  }

  /// Evaluates `serverTrust` for `host` against OS roots + any configured custom PEM CA
  /// anchors using a strict SSL hostname-verifying policy, returning a typed `URLError`
  /// on failure so callers never confuse TLS rejection with user cancellation.
  public func evaluateServerTrustResult(_ serverTrust: SecTrust, host: String) -> Result<Void, Error> {
    let policy = SecPolicyCreateSSL(true, host as CFString)
    let policyStatus = SecTrustSetPolicies(serverTrust, policy)
    guard policyStatus == errSecSuccess else {
      return .failure(
        URLError(
          .serverCertificateUntrusted,
          userInfo: [NSLocalizedDescriptionKey: "TLS policy setup failed for \(host) (OSStatus \(policyStatus))."]
        )
      )
    }
    let anchorStatus = applyTrustAnchors(to: serverTrust)
    guard anchorStatus == errSecSuccess else {
      return .failure(
        URLError(
          .serverCertificateUntrusted,
          userInfo: [NSLocalizedDescriptionKey: "Custom CA anchor setup failed for \(host) (OSStatus \(anchorStatus))."]
        )
      )
    }
    var evalError: CFError?
    if SecTrustEvaluateWithError(serverTrust, &evalError) {
      return .success(())
    }
    let description = (evalError as Error?)?.localizedDescription
      ?? "Server TLS certificate for \(host) failed trust evaluation."
    return .failure(
      URLError(
        .serverCertificateUntrusted,
        userInfo: [NSLocalizedDescriptionKey: description]
      )
    )
  }

  /// Evaluates `serverTrust` for `host` against OS roots + any configured custom PEM CA
  /// anchors using a strict SSL hostname-verifying policy.
  public func evaluateServerTrust(_ serverTrust: SecTrust, host: String) -> Bool {
    if case .success = evaluateServerTrustResult(serverTrust, host: host) {
      return true
    }
    return false
  }

  /// Consumes any recorded TLS trust failure for `(host, port)` after a session-level
  /// challenge cancellation so callers surface `URLError.serverCertificateUntrusted`
  /// instead of `URLError.cancelled`.
  public func consumeTrustFailure(forHost host: String, port: Int) -> Error? {
    let key = Self.hostPortKey(host: host, port: port)
    trustFailureLock.lock()
    defer { trustFailureLock.unlock() }
    return lastTrustFailuresByHostPort.removeValue(forKey: key)
  }

  private func recordTrustFailure(_ error: Error, host: String, port: Int) {
    let key = Self.hostPortKey(host: host, port: port)
    trustFailureLock.lock()
    lastTrustFailuresByHostPort[key] = error
    trustFailureLock.unlock()
  }

  private func clearTrustFailure(host: String, port: Int) {
    let key = Self.hostPortKey(host: host, port: port)
    trustFailureLock.lock()
    lastTrustFailuresByHostPort.removeValue(forKey: key)
    trustFailureLock.unlock()
  }

  private static func hostPortKey(host: String, port: Int) -> String {
    "\(OutpostAuthStoreCore.normalizeHost(host)):\(port)"
  }

  /// Handles `URLAuthenticationChallenge` for `NSURLAuthenticationMethodServerTrust`.
  /// Usable directly by composite `URLSessionTaskDelegate`/`URLSessionDownloadDelegate`
  /// implementations so every Outpost session shares one TLS verification path.
  ///
  /// When a custom-CA trust evaluation fails, `onTrustRejected` receives a
  /// `URLError(.serverCertificateUntrusted)` before the challenge is cancelled, allowing
  /// task delegates to surface a real certificate error instead of `URLError(.cancelled)`.
  public func handleChallenge(
    _ challenge: URLAuthenticationChallenge,
    onTrustRejected: ((Error) -> Void)? = nil,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust else {
      completionHandler(.performDefaultHandling, nil)
      return
    }
    guard !anchorCertificates.isEmpty else {
      completionHandler(.performDefaultHandling, nil)
      return
    }
    let host = challenge.protectionSpace.host
    let port = challenge.protectionSpace.port
    guard let serverTrust = challenge.protectionSpace.serverTrust else {
      let err = URLError(
        .serverCertificateUntrusted,
        userInfo: [NSLocalizedDescriptionKey: "Missing server trust object for \(host)."]
      )
      recordTrustFailure(err, host: host, port: port)
      onTrustRejected?(err)
      completionHandler(.cancelAuthenticationChallenge, nil)
      return
    }
    switch evaluateServerTrustResult(serverTrust, host: host) {
    case .success:
      clearTrustFailure(host: host, port: port)
      completionHandler(.useCredential, URLCredential(trust: serverTrust))
    case .failure(let error):
      recordTrustFailure(error, host: host, port: port)
      onTrustRejected?(error)
      completionHandler(.cancelAuthenticationChallenge, nil)
    }
  }

  public func urlSession(
    _ session: URLSession,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    handleChallenge(challenge, onTrustRejected: nil, completionHandler: completionHandler)
  }
}

/// Purpose-specific configuration options for creating ephemeral Outpost `URLSession`s.
public struct OutpostURLSessionOptions: Equatable, Sendable {
  public let timeoutIntervalForRequest: TimeInterval
  /// When `nil`, no fixed total transfer timeout cap is applied (uses Apple's native
  /// 7-day default while relying on idle `timeoutIntervalForRequest` for stall detection).
  public let timeoutIntervalForResource: TimeInterval?
  public let waitsForConnectivity: Bool

  public init(
    timeoutIntervalForRequest: TimeInterval = 30.0,
    timeoutIntervalForResource: TimeInterval? = 60.0,
    waitsForConnectivity: Bool = false
  ) {
    self.timeoutIntervalForRequest = timeoutIntervalForRequest
    self.timeoutIntervalForResource = timeoutIntervalForResource
    self.waitsForConnectivity = waitsForConnectivity
  }
}

/// Single injectable `URLSession` factory shared across Outpost Swift modules
/// (File Provider HTTP, streaming `tus` uploads, and callers such as auth, SSE, and CLI
/// that inject custom-CA sessions).
public protocol OutpostURLSessionFactoring: Sendable {
  var trustConfiguration: OutpostTLSTrustConfiguration { get }

  func makeConfiguration(options: OutpostURLSessionOptions) -> URLSessionConfiguration
  func makeTrustDelegate() -> OutpostTLSTrustSessionDelegate
  func makeSession(
    options: OutpostURLSessionOptions,
    delegate: URLSessionDelegate?,
    delegateQueue: OperationQueue?
  ) -> URLSession
}

public extension OutpostURLSessionFactoring {
  func makeSession(options: OutpostURLSessionOptions = OutpostURLSessionOptions()) -> URLSession {
    makeSession(options: options, delegate: nil, delegateQueue: nil)
  }
}

/// Concrete ephemeral `URLSession` factory configured with zero shared cache, zero cookie
/// storage, and unified OS-root + optional custom PEM CA TLS trust.
public final class OutpostURLSessionFactory: OutpostURLSessionFactoring, @unchecked Sendable {
  /// 7 days — matches Apple's native `URLSessionConfiguration.ephemeral` default so
  /// long streaming transfers never trip a fixed 300-second resource cap.
  public static let unboundedResourceTimeoutSeconds: TimeInterval = 7 * 24 * 60 * 60

  public let trustConfiguration: OutpostTLSTrustConfiguration
  private let protocolClasses: [AnyClass]?

  public init(
    trustConfiguration: OutpostTLSTrustConfiguration = .systemDefault,
    protocolClasses: [AnyClass]? = nil
  ) {
    self.trustConfiguration = trustConfiguration
    self.protocolClasses = protocolClasses
  }

  public func makeConfiguration(options: OutpostURLSessionOptions) -> URLSessionConfiguration {
    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
    config.urlCache = nil
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.timeoutIntervalForRequest = options.timeoutIntervalForRequest
    config.timeoutIntervalForResource = options.timeoutIntervalForResource ?? Self.unboundedResourceTimeoutSeconds
    config.waitsForConnectivity = options.waitsForConnectivity
    if let protocolClasses {
      config.protocolClasses = protocolClasses
    }
    return config
  }

  public func makeTrustDelegate() -> OutpostTLSTrustSessionDelegate {
    OutpostTLSTrustSessionDelegate(trustConfiguration: trustConfiguration)
  }

  public func makeSession(
    options: OutpostURLSessionOptions,
    delegate: URLSessionDelegate? = nil,
    delegateQueue: OperationQueue? = nil
  ) -> URLSession {
    let config = makeConfiguration(options: options)
    let resolvedDelegate = delegate ?? makeTrustDelegate()
    return URLSession(configuration: config, delegate: resolvedDelegate, delegateQueue: delegateQueue)
  }
}
