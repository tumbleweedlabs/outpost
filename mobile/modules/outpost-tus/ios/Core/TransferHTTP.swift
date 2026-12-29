import Foundation

#if canImport(OutpostAuthStoreCore)
@_exported import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
@_exported import OutpostAuthStore
#endif

/// Small, dependency-free helpers for Outpost's HTTP surface used by native transfers.
public enum TransferHTTP {
  public static func uploadsEndpoint(instanceUrl: String) -> URL? {
    endpoint(instanceUrl: instanceUrl, path: "/api/v1/uploads")
  }

  public static func downloadEndpoint(instanceUrl: String, itemId: String) -> URL? {
    guard itemId.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil else { return nil }
    return endpoint(instanceUrl: instanceUrl, path: "/api/v1/drive/items/\(itemId)/download")
  }

  /// Normalizes a hostname for comparison across Darwin/Foundation versions:
  /// trims whitespace, strips surrounding IPv6 literal brackets (`[::1]` -> `::1`),
  /// and lowercases.
  public static func normalizeHost(_ rawHost: String) -> String {
    OutpostAuthStoreCore.normalizeHost(rawHost)
  }

  /// True for ADR-0002 loopback hosts (`localhost`, `*.localhost`, `127.0.0.1`, `::1` / `[::1]`).
  public static func isLoopbackHost(_ rawHost: String) -> Bool {
    OutpostAuthStoreCore.isLoopbackHost(rawHost)
  }

  /// Validates and canonicalizes an Outpost Instance origin per ADR-0002:
  /// HTTPS for any host, or plain HTTP strictly for loopback hosts, with no embedded credentials,
  /// default ports stripped, and IPv6 literals bracketed cleanly.
  public static func normalizeOrigin(_ raw: String) -> String? {
    OutpostAuthStoreCore.normalizeOrigin(raw)
  }

  /// HTTPS only, except plain HTTP on loopback for local development (ADR-0002).
  public static func endpoint(instanceUrl: String, path: String) -> URL? {
    let trimmed = instanceUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let normalizedOrigin = normalizeOrigin(trimmed),
          let rawComponents = URLComponents(string: trimmed),
          var components = URLComponents(string: normalizedOrigin) else {
      return nil
    }
    let base = rawComponents.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    let cleanPath = path.hasPrefix("/") ? path : "/\(path)"
    components.path = base.isEmpty ? cleanPath : "/\(base)\(cleanPath)"
    components.query = nil
    components.fragment = nil
    return components.url
  }

  /// True when `url` has the same scheme, host and effective port as `instanceUrl`.
  /// A `tus` `Location` (and every later `HEAD`, `PATCH` or `DELETE` sent to it with
  /// the bearer token) must stay on the Instance that issued it.
  public static func isSameOrigin(_ url: URL, instanceUrl: String) -> Bool {
    guard let base = endpoint(instanceUrl: instanceUrl, path: "/"),
          let candidate = URLComponents(url: url, resolvingAgainstBaseURL: true),
          let expected = URLComponents(url: base, resolvingAgainstBaseURL: false),
          candidate.user == nil, candidate.password == nil,
          let scheme = candidate.scheme?.lowercased(), scheme == expected.scheme?.lowercased(),
          let candidateRawHost = candidate.host,
          let expectedRawHost = expected.host else {
      return false
    }
    let candidateHost = normalizeHost(candidateRawHost)
    let expectedHost = normalizeHost(expectedRawHost)
    guard !candidateHost.isEmpty, candidateHost == expectedHost else {
      return false
    }
    return effectivePort(candidate) == effectivePort(expected)
  }

  private static func effectivePort(_ components: URLComponents) -> Int? {
    if let port = components.port { return port }
    switch components.scheme?.lowercased() {
    case "https": return 443
    case "http": return 80
    default: return nil
    }
  }

  /// Builds a `TransferErrorInfo` from an HTTP failure, preferring the RFC 9457
  /// problem `code` (e.g. `already_exists`, `upload_offset_mismatch`) and preserving
  /// any conflict `current_etag` / `etag` payload field or response `ETag` header.
  public static func errorInfo(
    status: Int,
    body: Data?,
    fallbackCode: String,
    etagHeader: String? = nil
  ) -> TransferErrorInfo {
    var code = fallbackCode
    var message = "Request failed with HTTP \(status)"
    var etag: String?
    if let body,
       let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] {
      if let problemCode = json["code"] as? String, !problemCode.isEmpty {
        code = problemCode
      }
      if let detail = (json["detail"] as? String) ?? (json["title"] as? String), !detail.isEmpty {
        message = detail
      }
      if let rawETag = (json["current_etag"] as? String) ?? (json["etag"] as? String) {
        let trimmed = rawETag.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
          etag = trimmed
        }
      }
    }
    if etag == nil, let headerETag = etagHeader?.trimmingCharacters(in: .whitespacesAndNewlines), !headerETag.isEmpty {
      etag = headerETag
    }
    if status == 401 {
      code = "unauthorized"
    }
    // An expired or deleted tus session (24-hour expiry) answers 404 `not_found` (or no
    // body on HEAD). A more specific code, such as a missing parent folder, is kept.
    if (status == 404 || status == 410) && fallbackCode == "upload_failed"
      && (code == fallbackCode || code == "not_found") {
      code = "upload_session_expired"
    }
    return TransferErrorInfo(code: code, message: message, httpStatus: status, etag: etag)
  }

  /// Which request of a `tus` upload failed.
  public enum UploadPhase: Sendable {
    case create, resume, patch
  }

  public enum UploadFailureAction: Equatable, Sendable {
    /// Network or server trouble: try again later.
    case retryLater
    /// The access token was rejected early: force a refresh and try once more.
    case refreshToken
    /// The `tus` session is gone: start a new one from the staged bytes.
    case sessionExpired
    /// The Instance refused the upload (conflict, precondition, quota…): surface it.
    case fail
  }

  /// `status` is nil when no HTTP response arrived.
  public static func classifyUploadFailure(status: Int?, phase: UploadPhase) -> UploadFailureAction {
    guard let status else { return .retryLater }
    if status == 401 { return .refreshToken }
    if status >= 500 || status == 408 || status == 429 { return .retryLater }
    // On a chunk, 409 is `upload_offset_mismatch`; on creation it is a real conflict.
    if status == 409 && phase == .patch { return .retryLater }
    if (status == 404 || status == 410) && phase != .create { return .sessionExpired }
    return .fail
  }
}
