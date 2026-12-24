import CryptoKit
import Foundation
import Network
import OutpostAuthStoreCore
import Security

#if canImport(AppKit)
import AppKit
#endif

/// Injectable browser / custom-URL opener keeping `OutpostDriveMacCore` cleanly decoupled
/// and deterministic in unit tests.
public protocol DriveURLOpening: Sendable {
  @discardableResult
  func open(_ url: URL) -> Bool
}

public struct SystemDriveURLOpener: DriveURLOpening {
  public init() {}

  @discardableResult
  public func open(_ url: URL) -> Bool {
    #if canImport(AppKit)
    return NSWorkspace.shared.open(url)
    #else
    return false
    #endif
  }
}

public struct NoOpDriveURLOpener: DriveURLOpening {
  public init() {}
  @discardableResult
  public func open(_ url: URL) -> Bool { false }
}

/// RFC 7636 PKCE (`S256`) verifier + challenge pair.
public struct OutpostDrivePKCEPair: Equatable, Sendable {
  public let verifier: String
  public let challenge: String

  public init(verifier: String, challenge: String) {
    self.verifier = verifier
    self.challenge = challenge
  }

  public static func generate() -> OutpostDrivePKCEPair {
    let verifier = randomBase64URL(byteCount: 32)
    return fromVerifier(verifier)
  }

  public static func fromVerifier(_ verifier: String) -> OutpostDrivePKCEPair {
    let digest = SHA256.hash(data: Data(verifier.utf8))
    let challenge = base64URLEncode(Data(digest))
    return OutpostDrivePKCEPair(verifier: verifier, challenge: challenge)
  }

  public static func randomBase64URL(byteCount: Int) -> String {
    var bytes = [UInt8](repeating: 0, count: max(16, byteCount))
    let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    if status != errSecSuccess {
      for idx in bytes.indices {
        bytes[idx] = UInt8.random(in: 0...255)
      }
    }
    return base64URLEncode(Data(bytes))
  }

  public static func base64URLEncode(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }
}

public enum DriveOAuthLoopbackFamily: String, Codable, Equatable, Sendable {
  case ipv4
  case ipv6
}

public struct DriveOAuthLoginOptions: Equatable, Sendable {
  public static let defaultScopes = "drive:read drive:write offline_access"

  public let instanceUrl: String
  public let scopes: String
  public let loopback: DriveOAuthLoopbackFamily
  public let noBrowser: Bool
  public let expectedUserId: String?
  public let protocolRevision: Int
  public let deviceName: String?
  public let devicePlatform: String
  public let appVersion: String?

  public init(
    instanceUrl: String,
    scopes: String = DriveOAuthLoginOptions.defaultScopes,
    loopback: DriveOAuthLoopbackFamily = .ipv4,
    noBrowser: Bool = false,
    expectedUserId: String? = nil,
    protocolRevision: Int = RefreshOptions.defaultProtocolRevision,
    deviceName: String? = nil,
    devicePlatform: String = OutpostClientProfile.drive.defaultDevicePlatform,
    appVersion: String? = nil
  ) {
    self.instanceUrl = instanceUrl
    self.scopes = scopes
    self.loopback = loopback
    self.noBrowser = noBrowser
    let trimmedUser = expectedUserId?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.expectedUserId = (trimmedUser?.isEmpty == false) ? trimmedUser : nil
    self.protocolRevision = protocolRevision
    let trimmedDevice = deviceName?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.deviceName = (trimmedDevice?.isEmpty == false) ? trimmedDevice : nil
    let trimmedPlatform = devicePlatform.trimmingCharacters(in: .whitespacesAndNewlines)
    self.devicePlatform = trimmedPlatform.isEmpty ? OutpostClientProfile.drive.defaultDevicePlatform : trimmedPlatform
    let trimmedVersion = appVersion?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.appVersion = (trimmedVersion?.isEmpty == false) ? trimmedVersion : nil
  }
}

public struct DriveCapabilitiesSnapshot: Codable, Equatable, Sendable {
  public let userId: String
  public let capabilities: [String]
  public let externalLookupsEnabled: Bool
  public let shareLinksEnabled: Bool
  public let driveReadOnly: Bool
  public let driveCanDelete: Bool
  public let serverVersion: String?

  public init(
    userId: String,
    capabilities: [String],
    externalLookupsEnabled: Bool = true,
    shareLinksEnabled: Bool = true,
    driveReadOnly: Bool = false,
    driveCanDelete: Bool = true,
    serverVersion: String? = nil
  ) {
    self.userId = userId
    self.capabilities = Array(Set(capabilities)).sorted()
    self.externalLookupsEnabled = externalLookupsEnabled
    self.shareLinksEnabled = shareLinksEnabled
    self.driveReadOnly = driveReadOnly
    self.driveCanDelete = driveCanDelete
    self.serverVersion = serverVersion
  }
}

public struct DriveOAuthLoginResult: Equatable, Sendable {
  public let account: OutpostDriveAccountKey
  public let familyId: String
  public let scope: String
  public let accessExpiresAt: String
  public let capabilities: DriveCapabilitiesSnapshot

  public init(
    account: OutpostDriveAccountKey,
    familyId: String,
    scope: String,
    accessExpiresAt: String,
    capabilities: DriveCapabilitiesSnapshot
  ) {
    self.account = account
    self.familyId = familyId
    self.scope = scope
    self.accessExpiresAt = accessExpiresAt
    self.capabilities = capabilities
  }
}

public enum DriveOAuthError: Error, Equatable, LocalizedError, Sendable {
  case invalidInstanceURL(String)
  case loopbackBindFailed(String)
  case invalidCallbackURL(String)
  case stateMismatch
  case issuerMismatch(expected: String, actual: String)
  case authorizationDenied(code: String, description: String?)
  case callbackTimedOut
  case appTooOld(minProtocolRevision: Int?, message: String?)
  case tokenExchangeFailed(statusCode: Int, errorCode: String?, message: String?)
  case capabilitiesFetchFailed(statusCode: Int?, message: String)
  case userIdMismatch(expected: String, actual: String)
  case invalidTokenResponse(String)
  case revocationFailed(statusCode: Int?, message: String)
  case differentAccountAlreadySignedIn(existing: OutpostDriveAccountKey)
  case lockedAccountRequiresReconciliation

  public var errorDescription: String? {
    switch self {
    case .invalidInstanceURL(let raw):
      return "Invalid Outpost Instance URL '\(raw)'. Use https:// (or loopback http:// for local development)."
    case .loopbackBindFailed(let detail):
      return "Could not bind RFC 8252 loopback callback listener: \(detail)"
    case .invalidCallbackURL(let detail):
      return "Invalid OAuth callback URL: \(detail)"
    case .stateMismatch:
      return "OAuth callback state did not match the active sign-in session."
    case .issuerMismatch(let expected, let actual):
      return "OAuth callback issuer '\(actual)' did not match expected Instance '\(expected)'."
    case .authorizationDenied(let code, let description):
      return description ?? "Authorization failed (\(code))."
    case .callbackTimedOut:
      return "Timed out waiting for browser OAuth callback."
    case .appTooOld(let minRev, let message):
      if let message, !message.isEmpty { return message }
      if let minRev {
        return "This version of Outpost Drive is too old (server requires Drive protocol revision \(minRev))."
      }
      return "This version of Outpost Drive is too old for this Instance."
    case .tokenExchangeFailed(let status, let code, let message):
      return message ?? "OAuth token exchange failed (HTTP \(status)\(code.map { ", \($0)" } ?? ""))."
    case .capabilitiesFetchFailed(let status, let message):
      return status.map { "Failed to fetch /api/v1/me/capabilities (HTTP \($0)): \(message)" }
        ?? "Failed to fetch /api/v1/me/capabilities: \(message)"
    case .userIdMismatch(let expected, let actual):
      return "Signed-in account '\(actual)' did not match requested --user-id '\(expected)'."
    case .invalidTokenResponse(let detail):
      return "Invalid OAuth token response: \(detail)"
    case .revocationFailed(let status, let message):
      return status.map { "Token revocation failed (HTTP \($0)): \(message)" }
        ?? "Token revocation failed: \(message)"
    case .differentAccountAlreadySignedIn(let existing):
      return "Already signed in as '\(existing.userId)' on \(existing.instanceUrl). Sign out first before switching accounts."
    case .lockedAccountRequiresReconciliation:
      return "A locked account is present; reconcile or discard it before saving new credentials."
    }
  }
}

/// Active RFC 8252 loopback OAuth login session awaiting either the browser redirect
/// callback on `127.0.0.1` / `[::1]` or a pasted `--callback-url-stdin` URL.
public final class PendingDriveOAuthLogin: @unchecked Sendable {
  public static let callbackPath = "/oauth/callback"

  public let options: DriveOAuthLoginOptions
  public let normalizedInstanceURL: String
  public let authorizationURL: URL
  public let redirectURI: String
  public let loopbackPort: UInt16
  public let state: String
  public let pkce: OutpostDrivePKCEPair
  public let browserLaunched: Bool

  private let listener: NWListener
  private let queue: DispatchQueue
  private let lock = NSLock()
  private var activeConnections: [ObjectIdentifier: NWConnection] = [:]
  private var callbackResult: Result<String, Error>?
  private var waiters: [CheckedContinuation<String, Error>] = []
  private var isCancelled = false

  fileprivate init(
    options: DriveOAuthLoginOptions,
    normalizedInstanceURL: String,
    authorizationURL: URL,
    redirectURI: String,
    loopbackPort: UInt16,
    state: String,
    pkce: OutpostDrivePKCEPair,
    browserLaunched: Bool,
    listener: NWListener,
    queue: DispatchQueue
  ) {
    self.options = options
    self.normalizedInstanceURL = normalizedInstanceURL
    self.authorizationURL = authorizationURL
    self.redirectURI = redirectURI
    self.loopbackPort = loopbackPort
    self.state = state
    self.pkce = pkce
    self.browserLaunched = browserLaunched
    self.listener = listener
    self.queue = queue
  }

  deinit {
    cancel()
  }

  public func cancel() {
    lock.lock()
    let alreadyCancelled = isCancelled
    isCancelled = true
    let pendingWaiters = waiters
    waiters.removeAll()
    let conns = Array(activeConnections.values)
    activeConnections.removeAll()
    lock.unlock()

    if !alreadyCancelled {
      listener.cancel()
    }
    for conn in conns {
      conn.cancel()
    }
    for waiter in pendingWaiters {
      waiter.resume(throwing: CancellationError())
    }
  }

  fileprivate func acceptConnection(_ connection: NWConnection) {
    handleConnection(connection)
  }

  fileprivate func waitForCallbackCode(timeoutSeconds: TimeInterval?) async throws -> String {
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        var immediateResult: Result<String, Error>?
        lock.lock()
        if let existing = callbackResult {
          immediateResult = existing
        } else if isCancelled {
          immediateResult = .failure(CancellationError())
        } else {
          waiters.append(continuation)
        }
        lock.unlock()

        if let immediateResult {
          continuation.resume(with: immediateResult)
          return
        }

        if let timeoutSeconds, timeoutSeconds > 0 {
          let timer = DispatchSource.makeTimerSource(queue: queue)
          timer.schedule(deadline: .now() + timeoutSeconds)
          timer.setEventHandler { [weak self] in
            timer.cancel()
            self?.finishWithResult(.failure(DriveOAuthError.callbackTimedOut))
          }
          timer.resume()
        }
      }
    } onCancel: {
      self.cancel()
    }
  }

  private func finishWithResult(_ result: Result<String, Error>) {
    lock.lock()
    guard callbackResult == nil else {
      lock.unlock()
      return
    }
    callbackResult = result
    let pendingWaiters = waiters
    waiters.removeAll()
    lock.unlock()

    for waiter in pendingWaiters {
      waiter.resume(with: result)
    }
  }

  private func handleConnection(_ connection: NWConnection) {
    let id = ObjectIdentifier(connection)
    lock.lock()
    if isCancelled {
      lock.unlock()
      connection.cancel()
      return
    }
    activeConnections[id] = connection
    lock.unlock()

    connection.stateUpdateHandler = { [weak self] state in
      if case .cancelled = state {
        self?.removeConnection(id)
      } else if case .failed = state {
        self?.removeConnection(id)
      }
    }
    connection.start(queue: queue)
    readCallbackRequest(on: connection, buffer: Data())
  }

  private func removeConnection(_ id: ObjectIdentifier) {
    lock.lock()
    activeConnections.removeValue(forKey: id)
    lock.unlock()
  }

  private func readCallbackRequest(on connection: NWConnection, buffer: Data) {
    let maxBytes = 8192
    connection.receive(minimumIncompleteLength: 1, maximumLength: maxBytes) { [weak self] data, _, isComplete, error in
      guard let self else { return }
      var next = buffer
      if let data, !data.isEmpty {
        next.append(data)
      }
      let headerEnd = Data("\r\n\r\n".utf8)
      if next.range(of: headerEnd) != nil || next.count >= maxBytes || isComplete {
        self.processHTTPBytes(next, on: connection)
        return
      }
      if error != nil {
        connection.cancel()
        return
      }
      self.readCallbackRequest(on: connection, buffer: next)
    }
  }

  private func processHTTPBytes(_ data: Data, on connection: NWConnection) {
    guard !data.isEmpty,
          let text = String(data: data, encoding: .utf8),
          let requestLine = text.components(separatedBy: "\r\n").first else {
      sendHTMLResponse(on: connection, statusLine: "400 Bad Request", message: "Invalid OAuth callback request.")
      return
    }
    let parts = requestLine.split(separator: " ", maxSplits: 2)
    guard parts.count >= 2 else {
      sendHTMLResponse(on: connection, statusLine: "400 Bad Request", message: "Malformed OAuth callback request.")
      return
    }
    let method = String(parts[0])
    let target = String(parts[1])
    guard method == "GET" else {
      sendHTMLResponse(on: connection, statusLine: "405 Method Not Allowed", message: "Method not allowed.")
      return
    }
    guard let parsed = URLComponents(string: "http://localhost\(target)") else {
      sendHTMLResponse(on: connection, statusLine: "400 Bad Request", message: "Malformed callback URL.")
      return
    }
    guard parsed.path == Self.callbackPath else {
      sendHTMLResponse(on: connection, statusLine: "404 Not Found", message: "Not found.")
      return
    }

    let params = Self.extractQueryMap(parsed.queryItems)
    switch DriveOAuthService.validateCallbackParameters(
      params,
      expectedState: state,
      expectedInstanceURL: normalizedInstanceURL
    ) {
    case .success(let code):
      sendHTMLResponse(
        on: connection,
        statusLine: "200 OK",
        message: "Authorization received. Return to Outpost Drive to finish signing in. You may close this browser tab."
      )
      finishWithResult(.success(code))
    case .failure(DriveOAuthError.stateMismatch), .failure(DriveOAuthError.issuerMismatch):
      // Ignore rogue/stale local requests while keeping the listener alive for the real tab.
      sendHTMLResponse(
        on: connection,
        statusLine: "400 Bad Request",
        message: "Invalid sign-in state. Please complete sign-in from the active browser tab."
      )
    case .failure(let error):
      sendHTMLResponse(
        on: connection,
        statusLine: "400 Bad Request",
        message: "Outpost Drive sign-in could not be completed. Return to Outpost Drive for details."
      )
      finishWithResult(.failure(error))
    }
  }

  private func sendHTMLResponse(on connection: NWConnection, statusLine: String, message: String) {
    let body = """
    <!doctype html>
    <html><head><meta charset="utf-8"><title>Outpost Drive Sign-In</title></head>
    <body style="font-family:-apple-system,sans-serif;padding:2rem;">
    <p>\(message)</p>
    </body></html>
    """
    let bodyData = Data(body.utf8)
    let head = "HTTP/1.1 \(statusLine)\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(bodyData.count)\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n"
    var response = Data(head.utf8)
    response.append(bodyData)
    connection.send(content: response, isComplete: true, completion: .contentProcessed { _ in
      connection.cancel()
    })
  }

  fileprivate static func extractQueryMap(_ items: [URLQueryItem]?) -> [String: String] {
    var result: [String: String] = [:]
    for item in items ?? [] {
      result[item.name] = item.value ?? ""
    }
    return result
  }
}

/// Shared RFC 8252 PKCE browser OAuth service for macOS Outpost Drive (used by both the
/// native menu-bar app and the `outpost-drive` CLI).
public final class DriveOAuthService: @unchecked Sendable {
  public let authStore: OutpostAuthStoreCore
  public let customCAStore: OutpostDriveCustomCAStore
  public let controlStateStore: ControlStateStore
  public let urlOpener: DriveURLOpening
  private let clock: @Sendable () -> Date
  private let sessionFactoryOverride: OutpostURLSessionFactoring?

  public init(
    authStore: OutpostAuthStoreCore,
    customCAStore: OutpostDriveCustomCAStore,
    controlStateStore: ControlStateStore,
    urlOpener: DriveURLOpening = SystemDriveURLOpener(),
    sessionFactoryOverride: OutpostURLSessionFactoring? = nil,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.authStore = authStore
    self.customCAStore = customCAStore
    self.controlStateStore = controlStateStore
    self.urlOpener = urlOpener
    self.sessionFactoryOverride = sessionFactoryOverride
    self.clock = clock
  }

  /// Starts an RFC 8252 loopback OAuth PKCE (`S256`) login session on `127.0.0.1` or `[::1]`.
  public func startLogin(options: DriveOAuthLoginOptions) async throws -> PendingDriveOAuthLogin {
    let normalizedBase = try Self.normalizeInstanceURLWithPath(options.instanceUrl)
    let queue = DispatchQueue(label: "com.tumbleweedlabs.outpost.drive.oauth-loopback", attributes: .concurrent)

    let params = NWParameters.tcp
    params.allowLocalEndpointReuse = true
    params.requiredLocalEndpoint = .hostPort(
      host: options.loopback == .ipv6 ? .ipv6(.loopback) : .ipv4(.loopback),
      port: .any
    )

    let listener: NWListener
    do {
      listener = try NWListener(using: params)
    } catch {
      throw DriveOAuthError.loopbackBindFailed(error.localizedDescription)
    }

    final class EarlyConnectionBuffer: @unchecked Sendable {
      let lock = NSLock()
      var pending: [NWConnection] = []
      var handler: (@Sendable (NWConnection) -> Void)?
      func enqueue(_ conn: NWConnection) {
        lock.lock()
        let h = handler
        if h == nil {
          pending.append(conn)
        }
        lock.unlock()
        h?(conn)
      }
      func attach(_ h: @escaping @Sendable (NWConnection) -> Void) {
        lock.lock()
        handler = h
        let drained = pending
        pending.removeAll()
        lock.unlock()
        for conn in drained {
          h(conn)
        }
      }
    }
    let connectionBuffer = EarlyConnectionBuffer()
    listener.newConnectionHandler = { connection in
      connectionBuffer.enqueue(connection)
    }

    let boundPort: UInt16 = try await withCheckedThrowingContinuation { continuation in
      final class ListenerStartGate: @unchecked Sendable {
        private let lock = NSLock()
        private var resumed = false
        func claim() -> Bool {
          lock.lock()
          defer { lock.unlock() }
          if resumed { return false }
          resumed = true
          return true
        }
      }
      let gate = ListenerStartGate()
      listener.stateUpdateHandler = { state in
        switch state {
        case .ready:
          guard gate.claim() else { return }
          let port = listener.port?.rawValue ?? 0
          if port > 0 {
            continuation.resume(returning: port)
          } else {
            listener.cancel()
            continuation.resume(throwing: DriveOAuthError.loopbackBindFailed("Bound ephemeral port was 0"))
          }
        case .failed(let err):
          guard gate.claim() else { return }
          listener.cancel()
          continuation.resume(throwing: DriveOAuthError.loopbackBindFailed(err.localizedDescription))
        case .cancelled:
          guard gate.claim() else { return }
          continuation.resume(throwing: DriveOAuthError.loopbackBindFailed("Listener cancelled before ready"))
        default:
          break
        }
      }
      listener.start(queue: queue)
    }

    let redirectHost = options.loopback == .ipv6 ? "[::1]" : "127.0.0.1"
    let redirectURI = "http://\(redirectHost):\(boundPort)\(PendingDriveOAuthLogin.callbackPath)"
    let pkce = OutpostDrivePKCEPair.generate()
    let state = OutpostDrivePKCEPair.randomBase64URL(byteCount: 32)
    let authURL: URL
    do {
      authURL = try Self.buildAuthorizeURL(
        instanceUrl: normalizedBase,
        redirectURI: redirectURI,
        state: state,
        pkce: pkce,
        options: options
      )
    } catch {
      listener.cancel()
      throw error
    }

    let launched = options.noBrowser ? false : urlOpener.open(authURL)

    let pending = PendingDriveOAuthLogin(
      options: options,
      normalizedInstanceURL: normalizedBase,
      authorizationURL: authURL,
      redirectURI: redirectURI,
      loopbackPort: boundPort,
      state: state,
      pkce: pkce,
      browserLaunched: launched,
      listener: listener,
      queue: queue
    )
    connectionBuffer.attach { [weak pending] connection in
      pending?.acceptConnection(connection)
    }
    return pending
  }

  /// Waits for the browser redirect on the loopback listener, exchanges the code for tokens,
  /// verifies `/api/v1/me/capabilities` (`user_id` & `--user-id`), runs optional sign-in
  /// reconciliation (unlocking same user or wiping different locked user), and persists credentials.
  public func completeLoginWaitingForCallback(
    _ pending: PendingDriveOAuthLogin,
    timeoutSeconds: TimeInterval? = 300,
    onBeforeSaveAccount: (@Sendable (OutpostDriveAccountKey) async throws -> Void)? = nil
  ) async throws -> DriveOAuthLoginResult {
    defer { pending.cancel() }
    let code = try await pending.waitForCallbackCode(timeoutSeconds: timeoutSeconds)
    return try await finishExchangeAndPersist(
      pending: pending,
      authorizationCode: code,
      onBeforeSaveAccount: onBeforeSaveAccount
    )
  }

  /// Completes a headless `--no-browser` / `--callback-url-stdin` login from a pasted callback URL.
  public func completeLogin(
    _ pending: PendingDriveOAuthLogin,
    callbackURLString: String,
    onBeforeSaveAccount: (@Sendable (OutpostDriveAccountKey) async throws -> Void)? = nil
  ) async throws -> DriveOAuthLoginResult {
    defer { pending.cancel() }
    let trimmed = callbackURLString.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let components = URLComponents(string: trimmed) else {
      throw DriveOAuthError.invalidCallbackURL("Could not parse URL.")
    }
    guard components.path == PendingDriveOAuthLogin.callbackPath else {
      throw DriveOAuthError.invalidCallbackURL(
        "Unexpected callback path '\(components.path)'; expected '\(PendingDriveOAuthLogin.callbackPath)'."
      )
    }
    let params = PendingDriveOAuthLogin.extractQueryMap(components.queryItems)
    let code = try Self.validateCallbackParameters(
      params,
      expectedState: pending.state,
      expectedInstanceURL: pending.normalizedInstanceURL
    ).get()
    return try await finishExchangeAndPersist(
      pending: pending,
      authorizationCode: code,
      onBeforeSaveAccount: onBeforeSaveAccount
    )
  }

  /// Fetches `GET /api/v1/me/capabilities` with `Authorization: Bearer` and `X-Outpost-Drive-Protocol`.
  public func fetchCapabilities(
    instanceUrl: String,
    accessToken: String,
    protocolRevision: Int = RefreshOptions.defaultProtocolRevision
  ) async throws -> DriveCapabilitiesSnapshot {
    let endpoint = try Self.resolveEndpointURL(instanceUrl: instanceUrl, path: "/api/v1/me/capabilities")
    let (data, response) = try await performRequest(
      url: endpoint,
      method: "GET",
      headers: [
        "Authorization": "Bearer \(accessToken)",
        "Accept": "application/json",
        OutpostClientProfile.drive.protocolHeaderName: String(protocolRevision),
      ],
      body: nil
    )

    let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    if response.statusCode == 426 || (json?["error"] as? String) == "app_too_old" {
      let minRev = Self.intValue(json?["min_drive_protocol_revision"])
      let message = (json?["message"] as? String) ?? (json?["error_description"] as? String)
      recordAppTooOld(clientRevision: protocolRevision, minRevision: minRev, message: message)
      throw DriveOAuthError.appTooOld(minProtocolRevision: minRev, message: message)
    }
    guard (200...299).contains(response.statusCode), let json else {
      let msg = (json?["error_description"] as? String)
        ?? (json?["message"] as? String)
        ?? "HTTP \(response.statusCode)"
      throw DriveOAuthError.capabilitiesFetchFailed(statusCode: response.statusCode, message: msg)
    }

    guard let rawUserId = (json["user_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          !rawUserId.isEmpty else {
      throw DriveOAuthError.capabilitiesFetchFailed(
        statusCode: response.statusCode,
        message: "Response missing required user_id field."
      )
    }
    let capabilities = (json["capabilities"] as? [String]) ?? []
    let features = (json["features"] as? [String: Any]) ?? [:]
    let driveObj = (json["drive"] as? [String: Any]) ?? [:]
    let externalLookups = (features["external_lookups"] as? Bool) ?? true
    let shareLinks = (features["share_links"] as? Bool) ?? true
    let driveReadOnly = (driveObj["read_only"] as? Bool) ?? false
    let driveCanDelete = (driveObj["can_delete"] as? Bool) ?? true
    let serverVersion = (json["server_version"] as? String)

    return DriveCapabilitiesSnapshot(
      userId: rawUserId,
      capabilities: capabilities,
      externalLookupsEnabled: externalLookups,
      shareLinksEnabled: shareLinks,
      driveReadOnly: driveReadOnly,
      driveCanDelete: driveCanDelete,
      serverVersion: serverVersion
    )
  }

  /// Revokes an `outpost-drive` refresh/access token via `POST /api/v1/oauth/revoke`.
  public func revokeToken(
    instanceUrl: String,
    token: String,
    protocolRevision: Int = RefreshOptions.defaultProtocolRevision
  ) async throws {
    let endpoint = try Self.resolveEndpointURL(instanceUrl: instanceUrl, path: "/api/v1/oauth/revoke")
    let form: [(String, String)] = [
      ("client_id", OutpostClientProfile.drive.clientId),
      ("token", token),
    ]
    let (_, response) = try await performRequest(
      url: endpoint,
      method: "POST",
      headers: [
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
        OutpostClientProfile.drive.protocolHeaderName: String(protocolRevision),
      ],
      body: Data(FormURLEncoder.encode(form).utf8)
    )
    guard (200...299).contains(response.statusCode) else {
      throw DriveOAuthError.revocationFailed(
        statusCode: response.statusCode,
        message: "Server returned HTTP \(response.statusCode)"
      )
    }
  }

  // MARK: - Helpers

  private func finishExchangeAndPersist(
    pending: PendingDriveOAuthLogin,
    authorizationCode: String,
    onBeforeSaveAccount: (@Sendable (OutpostDriveAccountKey) async throws -> Void)?
  ) async throws -> DriveOAuthLoginResult {
    let tokenEndpoint = try Self.resolveEndpointURL(
      instanceUrl: pending.normalizedInstanceURL,
      path: "/api/v1/oauth/token"
    )
    var form: [(String, String)] = [
      ("grant_type", "authorization_code"),
      ("client_id", OutpostClientProfile.drive.clientId),
      ("redirect_uri", pending.redirectURI),
      ("code", authorizationCode),
      ("code_verifier", pending.pkce.verifier),
      ("drive_protocol_revision", String(pending.options.protocolRevision)),
      ("device_platform", pending.options.devicePlatform),
    ]
    if let deviceName = pending.options.deviceName {
      form.append(("device_name", deviceName))
    }
    if let appVersion = pending.options.appVersion {
      form.append(("app_version", appVersion))
    }

    let requestStartedAt = clock()
    let (data, response) = try await performRequest(
      url: tokenEndpoint,
      method: "POST",
      headers: [
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
        OutpostClientProfile.drive.protocolHeaderName: String(pending.options.protocolRevision),
      ],
      body: Data(FormURLEncoder.encode(form).utf8)
    )

    let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    let errorCode = (json?["error"] as? String) ?? (json?["code"] as? String)

    if response.statusCode == 426 || errorCode == "app_too_old" {
      let minRev = Self.intValue(json?["min_drive_protocol_revision"])
      let message = (json?["message"] as? String) ?? (json?["error_description"] as? String)
      recordAppTooOld(clientRevision: pending.options.protocolRevision, minRevision: minRev, message: message)
      throw DriveOAuthError.appTooOld(minProtocolRevision: minRev, message: message)
    }

    guard (200...299).contains(response.statusCode), let json else {
      let message = (json?["error_description"] as? String) ?? (json?["message"] as? String)
      throw DriveOAuthError.tokenExchangeFailed(
        statusCode: response.statusCode,
        errorCode: errorCode,
        message: message
      )
    }

    let accessToken = (json["access_token"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let refreshToken = (json["refresh_token"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let familyId = (json["family_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let scope = (json["scope"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? pending.options.scopes
    let expiresIn = Self.doubleValue(json["expires_in"])

    guard !accessToken.isEmpty, !refreshToken.isEmpty, !familyId.isEmpty, let expiresIn, expiresIn > 0 else {
      throw DriveOAuthError.invalidTokenResponse("Missing access_token, refresh_token, family_id, or expires_in.")
    }

    let capabilities: DriveCapabilitiesSnapshot
    do {
      capabilities = try await fetchCapabilities(
        instanceUrl: pending.normalizedInstanceURL,
        accessToken: accessToken,
        protocolRevision: pending.options.protocolRevision
      )
    } catch {
      // Best-effort revoke newly minted token if capability verification failed.
      try? await revokeToken(
        instanceUrl: pending.normalizedInstanceURL,
        token: refreshToken,
        protocolRevision: pending.options.protocolRevision
      )
      throw error
    }

    if let expected = pending.options.expectedUserId, expected != capabilities.userId {
      try? await revokeToken(
        instanceUrl: pending.normalizedInstanceURL,
        token: refreshToken,
        protocolRevision: pending.options.protocolRevision
      )
      throw DriveOAuthError.userIdMismatch(expected: expected, actual: capabilities.userId)
    }

    let account = OutpostDriveAccountKey(
      instanceUrl: pending.normalizedInstanceURL,
      userId: capabilities.userId
    )
    if let onBeforeSaveAccount {
      do {
        try await onBeforeSaveAccount(account)
      } catch {
        try? await revokeToken(
          instanceUrl: pending.normalizedInstanceURL,
          token: refreshToken,
          protocolRevision: pending.options.protocolRevision
        )
        throw error
      }
    } else {
      // Built-in guard: never silently mix credentials with a different currently signed-in
      // or locked account even when callers omit `onBeforeSaveAccount`.
      let existingMarker = authStore.getSignInMarker()
      if existingMarker.signedIn,
         let existingInst = existingMarker.instanceUrl,
         let existingUid = existingMarker.userId {
        let existingAccount = OutpostDriveAccountKey(instanceUrl: existingInst, userId: existingUid)
        if existingAccount != account {
          try? await revokeToken(
            instanceUrl: pending.normalizedInstanceURL,
            token: refreshToken,
            protocolRevision: pending.options.protocolRevision
          )
          throw DriveOAuthError.differentAccountAlreadySignedIn(existing: existingAccount)
        }
      }
      if let lockState = controlStateStore.load()?.lockState, lockState.isLocked {
        try? await revokeToken(
          instanceUrl: pending.normalizedInstanceURL,
          token: refreshToken,
          protocolRevision: pending.options.protocolRevision
        )
        throw DriveOAuthError.lockedAccountRequiresReconciliation
      }
    }

    let accessExpiresAt = OutpostAuthStoreCore.formatISO8601(requestStartedAt.addingTimeInterval(expiresIn))
    let record = AuthCredentialRecord(
      instanceUrl: pending.normalizedInstanceURL,
      clientId: OutpostClientProfile.drive.clientId,
      familyId: familyId,
      refreshToken: refreshToken,
      accessToken: accessToken,
      accessExpiresAt: accessExpiresAt,
      pendingAttemptId: nil
    )

    do {
      try authStore.saveCredentials(record, userId: capabilities.userId)
    } catch {
      try? await revokeToken(
        instanceUrl: pending.normalizedInstanceURL,
        token: refreshToken,
        protocolRevision: pending.options.protocolRevision
      )
      throw error
    }
    try? authStore.setSharedCapabilities(
      SharedCapabilitiesMetadata(
        instanceUrl: pending.normalizedInstanceURL,
        capabilities: capabilities.capabilities,
        serverVersion: capabilities.serverVersion,
        updatedAt: OutpostISO8601.format(clock())
      )
    )
    let metaChecker = DriveServerMetaChecker(
      customCAStore: customCAStore,
      controlStateStore: controlStateStore,
      protocolRevision: pending.options.protocolRevision,
      sessionFactoryOverride: sessionFactoryOverride,
      clock: clock
    )
    if await metaChecker.checkCompatibility(instanceUrl: pending.normalizedInstanceURL) == nil {
      let now = OutpostISO8601.format(clock())
      _ = try? controlStateStore.resolveCompatibilityIfNeeded(
        nextCompatibility: DriveCompatibilityState(
          status: .ok,
          clientProtocolRevision: pending.options.protocolRevision,
          recordedAt: now
        ),
        protocolRevision: pending.options.protocolRevision,
        now: now
      )
    }

    return DriveOAuthLoginResult(
      account: account,
      familyId: familyId,
      scope: scope,
      accessExpiresAt: accessExpiresAt,
      capabilities: capabilities
    )
  }

  private func recordAppTooOld(clientRevision: Int, minRevision: Int?, message: String?) {
    let now = OutpostISO8601.format(clock())
    try? controlStateStore.setCompatibility(
      DriveCompatibilityState(
        status: .appTooOld,
        clientProtocolRevision: clientRevision,
        serverMinProtocolRevision: minRevision,
        message: message,
        recordedAt: now
      ),
      now: now
    )
  }

  private func performRequest(
    url: URL,
    method: String,
    headers: [String: String],
    body: Data?
  ) async throws -> (Data, HTTPURLResponse) {
    let factory: OutpostURLSessionFactoring
    if let sessionFactoryOverride {
      factory = sessionFactoryOverride
    } else {
      factory = try customCAStore.makeSessionFactory()
    }
    let trustDelegate = factory.makeTrustDelegate()
    let redirectGuardDelegate = SameOriginRedirectSessionDelegate(trustDelegate: trustDelegate)
    let session = factory.makeSession(
      options: OutpostURLSessionOptions(
        timeoutIntervalForRequest: 15,
        timeoutIntervalForResource: 30
      ),
      delegate: redirectGuardDelegate,
      delegateQueue: nil
    )
    defer { session.finishTasksAndInvalidate() }

    var request = URLRequest(url: url)
    request.httpMethod = method
    request.httpBody = body
    for (name, value) in headers {
      request.setValue(value, forHTTPHeaderField: name)
    }

    let host = url.host ?? ""
    let port = url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80)

    do {
      let (data, response) = try await session.data(for: request)
      guard let httpResponse = response as? HTTPURLResponse else {
        throw URLError(.badServerResponse)
      }
      return (data, httpResponse)
    } catch {
      if let urlError = error as? URLError,
         urlError.code == .cancelled,
         let tlsFailure = trustDelegate.consumeTrustFailure(forHost: host, port: port) {
        throw tlsFailure
      }
      throw error
    }
  }

  public static func buildAuthorizeURL(
    instanceUrl: String,
    redirectURI: String,
    state: String,
    pkce: OutpostDrivePKCEPair,
    options: DriveOAuthLoginOptions
  ) throws -> URL {
    let baseEndpoint = try resolveEndpointURL(instanceUrl: instanceUrl, path: "/api/v1/oauth/authorize")
    guard var components = URLComponents(url: baseEndpoint, resolvingAgainstBaseURL: false) else {
      throw DriveOAuthError.invalidInstanceURL(instanceUrl)
    }
    var items: [URLQueryItem] = [
      URLQueryItem(name: "client_id", value: OutpostClientProfile.drive.clientId),
      URLQueryItem(name: "response_type", value: "code"),
      URLQueryItem(name: "redirect_uri", value: redirectURI),
      URLQueryItem(name: "state", value: state),
      URLQueryItem(name: "code_challenge_method", value: "S256"),
      URLQueryItem(name: "code_challenge", value: pkce.challenge),
      URLQueryItem(name: "scope", value: options.scopes),
      URLQueryItem(name: "drive_protocol_revision", value: String(options.protocolRevision)),
      URLQueryItem(name: "device_platform", value: options.devicePlatform),
    ]
    if let deviceName = options.deviceName {
      items.append(URLQueryItem(name: "device_name", value: deviceName))
    }
    if let appVersion = options.appVersion {
      items.append(URLQueryItem(name: "app_version", value: appVersion))
    }
    components.queryItems = items
    guard let url = components.url else {
      throw DriveOAuthError.invalidInstanceURL(instanceUrl)
    }
    return url
  }

  public static func validateCallbackParameters(
    _ params: [String: String],
    expectedState: String,
    expectedInstanceURL: String
  ) -> Result<String, DriveOAuthError> {
    guard let returnedState = params["state"], constantTimeEquals(returnedState, expectedState) else {
      return .failure(.stateMismatch)
    }

    if let rawIssuer = params["iss"], !rawIssuer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      guard let normalizedIssuer = try? normalizeInstanceURLWithPath(rawIssuer) else {
        return .failure(.issuerMismatch(expected: expectedInstanceURL, actual: rawIssuer))
      }
      if normalizedIssuer != expectedInstanceURL {
        return .failure(.issuerMismatch(expected: expectedInstanceURL, actual: normalizedIssuer))
      }
    }

    if let errorCode = params["error"], !errorCode.isEmpty {
      if errorCode == "app_too_old" {
        let minRev = params["min_drive_protocol_revision"].flatMap(Int.init)
        return .failure(.appTooOld(minProtocolRevision: minRev, message: params["error_description"]))
      }
      return .failure(.authorizationDenied(code: errorCode, description: params["error_description"]))
    }

    guard let code = params["code"]?.trimmingCharacters(in: .whitespacesAndNewlines), !code.isEmpty else {
      return .failure(.invalidCallbackURL("Callback missing authorization code."))
    }
    return .success(code)
  }

  public static func normalizeInstanceURLWithPath(_ raw: String) throws -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let normalizedOrigin = OutpostAuthStoreCore.normalizeOrigin(trimmed),
          let rawComponents = URLComponents(string: trimmed) else {
      throw DriveOAuthError.invalidInstanceURL(raw)
    }
    let cleanPath = rawComponents.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    if cleanPath.isEmpty {
      return normalizedOrigin
    }
    return "\(normalizedOrigin)/\(cleanPath)"
  }

  public static func resolveEndpointURL(instanceUrl: String, path: String) throws -> URL {
    let normalized = try normalizeInstanceURLWithPath(instanceUrl)
    guard var components = URLComponents(string: normalized) else {
      throw DriveOAuthError.invalidInstanceURL(instanceUrl)
    }
    components.query = nil
    components.fragment = nil
    let basePath = components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    let cleanPath = path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    components.path = basePath.isEmpty ? "/\(cleanPath)" : "/\(basePath)/\(cleanPath)"
    guard let url = components.url else {
      throw DriveOAuthError.invalidInstanceURL(instanceUrl)
    }
    return url
  }

  private static func constantTimeEquals(_ a: String, _ b: String) -> Bool {
    let bytesA = Array(a.utf8)
    let bytesB = Array(b.utf8)
    guard bytesA.count == bytesB.count else { return false }
    var diff: UInt8 = 0
    for idx in bytesA.indices {
      diff |= bytesA[idx] ^ bytesB[idx]
    }
    return diff == 0
  }

  private static func intValue(_ raw: Any?) -> Int? {
    if let i = raw as? Int { return i }
    if let n = raw as? NSNumber { return n.intValue }
    if let s = raw as? String { return Int(s) }
    return nil
  }

  private static func doubleValue(_ raw: Any?) -> Double? {
    if let d = raw as? Double, d.isFinite { return d }
    if let i = raw as? Int { return Double(i) }
    if let n = raw as? NSNumber, n.doubleValue.isFinite { return n.doubleValue }
    return nil
  }
}

/// Shared `URLSessionTaskDelegate` delegating TLS trust to `OutpostTLSTrustSessionDelegate`
/// while refusing cross-origin HTTP redirects so `Authorization: Bearer` tokens can never
/// leak to a third-party host.
final class SameOriginRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  let trustDelegate: OutpostTLSTrustSessionDelegate

  init(trustDelegate: OutpostTLSTrustSessionDelegate) {
    self.trustDelegate = trustDelegate
    super.init()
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
    guard Self.isSameOrigin(original: task.originalRequest?.url, redirected: request.url) else {
      completionHandler(nil)
      return
    }
    completionHandler(request)
  }

  static func isSameOrigin(original: URL?, redirected: URL?) -> Bool {
    guard let orig = original, let next = redirected,
          let origScheme = orig.scheme?.lowercased(),
          let nextScheme = next.scheme?.lowercased(),
          let origHost = orig.host,
          let nextHost = next.host else {
      return false
    }
    let origPort = orig.port ?? (origScheme == "https" ? 443 : 80)
    let nextPort = next.port ?? (nextScheme == "https" ? 443 : 80)
    return origScheme == nextScheme &&
      OutpostAuthStoreCore.normalizeHost(origHost) == OutpostAuthStoreCore.normalizeHost(nextHost) &&
      origPort == nextPort
  }
}
