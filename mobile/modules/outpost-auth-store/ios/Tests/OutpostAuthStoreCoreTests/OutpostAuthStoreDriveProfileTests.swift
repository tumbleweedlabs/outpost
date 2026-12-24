import Foundation
import Network
import Security
import XCTest
@testable import OutpostAuthStoreCore

// MARK: - Ephemeral Custom-CA TLS Test Server (Zero Thread.sleep)

private enum AuthTestTLSFixture {
  static func generateCAAndLeaf(
    in directory: URL,
    prefix: String
  ) throws -> (caPEM: String, leafIdentity: SecIdentity) {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)

    let caKeyURL = directory.appendingPathComponent("\(prefix)-ca-key.pem")
    let caCertURL = directory.appendingPathComponent("\(prefix)-ca-cert.pem")
    let caCfgURL = directory.appendingPathComponent("\(prefix)-ca.cnf")
    let leafKeyURL = directory.appendingPathComponent("\(prefix)-leaf-key.pem")
    let leafCsrURL = directory.appendingPathComponent("\(prefix)-leaf.csr")
    let leafCertURL = directory.appendingPathComponent("\(prefix)-leaf-cert.pem")
    let leafCfgURL = directory.appendingPathComponent("\(prefix)-leaf.cnf")
    let leafP12URL = directory.appendingPathComponent("\(prefix)-leaf.p12")

    let caConfig = """
    [req]
    distinguished_name = req_dn
    x509_extensions = v3_ca
    prompt = no
    [req_dn]
    CN = Outpost Auth Test CA \(prefix)
    [v3_ca]
    basicConstraints = critical,CA:TRUE
    keyUsage = critical,keyCertSign,cRLSign
    subjectKeyIdentifier = hash
    """
    try caConfig.write(to: caCfgURL, atomically: true, encoding: .utf8)

    try runOpenSSL([
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", caKeyURL.path, "-out", caCertURL.path,
      "-days", "7", "-sha256", "-config", caCfgURL.path, "-extensions", "v3_ca",
    ])

    let leafConfig = """
    [req]
    distinguished_name = req_dn
    req_extensions = v3_req
    prompt = no
    [req_dn]
    CN = outpost-auth-\(prefix)
    [v3_req]
    basicConstraints = critical,CA:FALSE
    keyUsage = critical,digitalSignature,keyEncipherment
    extendedKeyUsage = serverAuth
    subjectAltName = IP:127.0.0.1,IP:::1,DNS:localhost
    """
    try leafConfig.write(to: leafCfgURL, atomically: true, encoding: .utf8)

    try runOpenSSL([
      "req", "-newkey", "rsa:2048", "-nodes",
      "-keyout", leafKeyURL.path, "-out", leafCsrURL.path, "-config", leafCfgURL.path,
    ])
    try runOpenSSL([
      "x509", "-req", "-in", leafCsrURL.path,
      "-CA", caCertURL.path, "-CAkey", caKeyURL.path, "-CAcreateserial",
      "-out", leafCertURL.path, "-days", "7", "-sha256",
      "-extfile", leafCfgURL.path, "-extensions", "v3_req",
    ])
    try runOpenSSL([
      "pkcs12", "-export", "-inkey", leafKeyURL.path, "-in", leafCertURL.path,
      "-certfile", caCertURL.path, "-passout", "pass:testpass", "-out", leafP12URL.path,
    ])

    let caPEM = try String(contentsOf: caCertURL, encoding: .utf8)
    let p12Data = try Data(contentsOf: leafP12URL)
    var items: CFArray?
    let status = SecPKCS12Import(
      p12Data as CFData,
      [kSecImportExportPassphrase as String: "testpass"] as CFDictionary,
      &items
    )
    guard status == errSecSuccess,
          let array = items as? [[String: Any]],
          let identity = array.first?[kSecImportItemIdentity as String] else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
    }
    return (caPEM, identity as! SecIdentity)
  }

  private static func runOpenSSL(_ args: [String]) throws {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    p.arguments = ["openssl"] + args
    let err = Pipe()
    p.standardError = err
    p.standardOutput = Pipe()
    try p.run()
    p.waitUntilExit()
    if p.terminationStatus != 0 {
      let msg = String(data: err.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
      throw NSError(
        domain: "AuthTestTLSFixture",
        code: Int(p.terminationStatus),
        userInfo: [NSLocalizedDescriptionKey: msg]
      )
    }
  }
}

private final class LocalTokenTestServer: @unchecked Sendable {
  struct ReceivedRequest: Sendable {
    let path: String
    let headers: [String: String]
    let body: String
  }

  private let listener: NWListener
  private let queue = DispatchQueue(label: "com.tumbleweedlabs.outpost.auth.test-server", attributes: .concurrent)
  private let lock = NSLock()
  private var connections: [ObjectIdentifier: NWConnection] = [:]
  private var received: [ReceivedRequest] = []
  private let handler: @Sendable (ReceivedRequest) -> (status: Int, body: String)
  private(set) var port: UInt16 = 0
  let scheme: String
  let ipv6: Bool

  var baseURL: String {
    ipv6 ? "\(scheme)://[::1]:\(port)" : "\(scheme)://127.0.0.1:\(port)"
  }

  func recordedRequests() -> [ReceivedRequest] {
    lock.lock()
    defer { lock.unlock() }
    return received
  }

  init(
    ipv6: Bool = false,
    tlsIdentity: SecIdentity? = nil,
    handler: @escaping @Sendable (ReceivedRequest) -> (status: Int, body: String)
  ) throws {
    self.ipv6 = ipv6
    self.scheme = tlsIdentity == nil ? "http" : "https"
    self.handler = handler

    let tcp = NWProtocolTCP.Options()
    let params: NWParameters
    if let tlsIdentity {
      let tls = NWProtocolTLS.Options()
      guard let secId = sec_identity_create(tlsIdentity) else {
        throw NSError(domain: "LocalTokenTestServer", code: 1)
      }
      sec_protocol_options_set_local_identity(tls.securityProtocolOptions, secId)
      params = NWParameters(tls: tls, tcp: tcp)
    } else {
      params = NWParameters(tls: nil, tcp: tcp)
    }
    params.allowLocalEndpointReuse = true
    params.requiredLocalEndpoint = ipv6
      ? .hostPort(host: .ipv6(.loopback), port: .any)
      : .hostPort(host: .ipv4(.loopback), port: .any)

    let listener = try NWListener(using: params)
    self.listener = listener

    let readySem = DispatchSemaphore(value: 0)
    let stateLock = NSLock()
    var readyErr: Error?
    var resolvedPort: UInt16 = 0
    var signalled = false

    listener.stateUpdateHandler = { state in
      stateLock.lock()
      defer { stateLock.unlock() }
      guard !signalled else { return }
      switch state {
      case .ready:
        resolvedPort = listener.port?.rawValue ?? 0
        signalled = true
        readySem.signal()
      case .failed(let e):
        readyErr = e
        signalled = true
        readySem.signal()
      default:
        break
      }
    }

    listener.newConnectionHandler = { [weak self] conn in
      self?.accept(conn)
    }

    listener.start(queue: queue)
    guard readySem.wait(timeout: .now() + 5.0) == .success else {
      listener.cancel()
      throw NSError(domain: "LocalTokenTestServer", code: 2)
    }
    if let readyErr {
      listener.cancel()
      throw readyErr
    }
    self.port = resolvedPort
  }

  deinit { stop() }

  func stop() {
    listener.cancel()
    lock.lock()
    let all = Array(connections.values)
    connections.removeAll()
    lock.unlock()
    for c in all { c.cancel() }
  }

  private func accept(_ conn: NWConnection) {
    let id = ObjectIdentifier(conn)
    lock.lock()
    connections[id] = conn
    lock.unlock()
    conn.stateUpdateHandler = { [weak self] st in
      if case .cancelled = st { self?.drop(id) }
      else if case .failed = st { self?.drop(id) }
    }
    conn.start(queue: queue)
    readRequest(conn, accumulated: Data())
  }

  private func drop(_ id: ObjectIdentifier) {
    lock.lock()
    connections.removeValue(forKey: id)
    lock.unlock()
  }

  private func readRequest(_ conn: NWConnection, accumulated: Data) {
    conn.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, error in
      guard let self else { return }
      var next = accumulated
      if let data, !data.isEmpty { next.append(data) }
      if let parsed = Self.parse(next) {
        self.lock.lock()
        self.received.append(parsed)
        self.lock.unlock()

        let (status, body) = self.handler(parsed)
        let bodyData = Data(body.utf8)
        let header =
          "HTTP/1.1 \(status) OK\r\n" +
          "Content-Type: application/json\r\n" +
          "Content-Length: \(bodyData.count)\r\n" +
          "Connection: close\r\n\r\n"
        var payload = Data(header.utf8)
        payload.append(bodyData)
        conn.send(content: payload, completion: .contentProcessed { _ in
          conn.cancel()
        })
        return
      }
      if isComplete || error != nil {
        conn.cancel()
        return
      }
      self.readRequest(conn, accumulated: next)
    }
  }

  private static func parse(_ data: Data) -> ReceivedRequest? {
    let delim = Data("\r\n\r\n".utf8)
    guard let end = data.range(of: delim),
          let head = String(data: data[..<end.lowerBound], encoding: .utf8) else {
      return nil
    }
    let lines = head.components(separatedBy: "\r\n")
    guard let first = lines.first else { return nil }
    let parts = first.split(separator: " ", maxSplits: 2)
    guard parts.count >= 2 else { return nil }

    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
      guard let colon = line.firstIndex(of: ":") else { continue }
      headers[line[..<colon].trimmingCharacters(in: .whitespaces)] =
        line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
    }

    let bodySlice = data[end.upperBound...]
    if let lenStr = headers.first(where: { $0.key.lowercased() == "content-length" })?.value,
       let expected = Int(lenStr) {
      guard bodySlice.count >= expected else { return nil }
      let bodyData = Data(bodySlice.prefix(expected))
      return ReceivedRequest(
        path: String(parts[1]),
        headers: headers,
        body: String(data: bodyData, encoding: .utf8) ?? ""
      )
    }
    return ReceivedRequest(
      path: String(parts[1]),
      headers: headers,
      body: String(data: Data(bodySlice), encoding: .utf8) ?? ""
    )
  }
}

private final class DriveTestCredentialStorage: CredentialStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var state: CredentialReadResult = .empty

  func peek() -> AuthCredentialRecord? {
    lock.lock()
    defer { lock.unlock() }
    if case .ok(let record) = state { return record }
    return nil
  }

  func read() -> CredentialReadResult {
    lock.lock()
    defer { lock.unlock() }
    return state
  }

  func save(_ record: AuthCredentialRecord) throws {
    lock.lock()
    defer { lock.unlock() }
    guard record.isValid else { throw AuthStoreError.invalidRecord }
    state = .ok(record)
  }

  func clear() throws {
    lock.lock()
    defer { lock.unlock() }
    state = .empty
  }
}

final class OutpostAuthStoreDriveProfileTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-auth-drive-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  // MARK: - Slice 1: IPv6 [::1] Origin Normalization & Custom-CA URLSession Injection

  func testNormalizeOriginAndResolveTokenEndpointHandleIPv6LoopbackCleanly() {
    XCTAssertEqual(OutpostAuthStoreCore.normalizeHost("[::1]"), "::1")
    XCTAssertEqual(OutpostAuthStoreCore.normalizeHost("  [::1]  "), "::1")
    XCTAssertTrue(OutpostAuthStoreCore.isLoopbackHost("[::1]"))
    XCTAssertTrue(OutpostAuthStoreCore.isLoopbackHost("::1"))
    XCTAssertTrue(OutpostAuthStoreCore.isLoopbackHost("127.0.0.1"))
    XCTAssertTrue(OutpostAuthStoreCore.isLoopbackHost("localhost"))
    XCTAssertTrue(OutpostAuthStoreCore.isLoopbackHost("dev.localhost"))
    XCTAssertFalse(OutpostAuthStoreCore.isLoopbackHost("2001:db8::1"))

    XCTAssertEqual(OutpostAuthStoreCore.normalizeOrigin("http://[::1]:8080/"), "http://[::1]:8080")
    XCTAssertEqual(OutpostAuthStoreCore.normalizeOrigin("http://[::1]:80/"), "http://[::1]")
    XCTAssertEqual(OutpostAuthStoreCore.normalizeOrigin("http://[::1]"), "http://[::1]")
    XCTAssertEqual(OutpostAuthStoreCore.normalizeOrigin("https://[::1]:8443/"), "https://[::1]:8443")
    XCTAssertEqual(OutpostAuthStoreCore.normalizeOrigin("https://[::1]:443/"), "https://[::1]")
    XCTAssertNil(OutpostAuthStoreCore.normalizeOrigin("http://[2001:db8::1]:8080"))
    XCTAssertNil(OutpostAuthStoreCore.normalizeOrigin("http://remote.example.com"))
    XCTAssertNil(OutpostAuthStoreCore.normalizeOrigin("https://user:pass@[::1]:8443"))
    XCTAssertNil(OutpostAuthStoreCore.normalizeOrigin("https://user%40evil.com"))

    XCTAssertEqual(
      OutpostAuthStoreCore.resolveTokenEndpointURL(instanceUrl: "http://[::1]:8080")?.absoluteString,
      "http://[::1]:8080/api/v1/oauth/token"
    )
    XCTAssertEqual(
      OutpostAuthStoreCore.resolveTokenEndpointURL(instanceUrl: "http://[::1]:80/subpath/?q=1#frag")?.absoluteString,
      "http://[::1]/subpath/api/v1/oauth/token"
    )
    XCTAssertEqual(
      OutpostAuthStoreCore.resolveTokenEndpointURL(instanceUrl: "https://[::1]:8443/")?.absoluteString,
      "https://[::1]:8443/api/v1/oauth/token"
    )
    XCTAssertNil(OutpostAuthStoreCore.resolveTokenEndpointURL(instanceUrl: "http://[2001:db8::1]:8080"))

    // Internationalized domains (both punycode and Unicode IDN) normalize cleanly without
    // false rejection, while percent-encoded authority tricks remain rejected.
    XCTAssertEqual(
      OutpostAuthStoreCore.normalizeOrigin("https://xn--bcher-kva.example/"),
      "https://xn--bcher-kva.example"
    )
    XCTAssertEqual(
      OutpostAuthStoreCore.resolveTokenEndpointURL(instanceUrl: "https://xn--bcher-kva.example")?.absoluteString,
      "https://xn--bcher-kva.example/api/v1/oauth/token"
    )
    XCTAssertEqual(
      OutpostAuthStoreCore.normalizeOrigin("https://bücher.example/"),
      "https://xn--bcher-kva.example"
    )
    XCTAssertEqual(
      OutpostAuthStoreCore.resolveTokenEndpointURL(instanceUrl: "https://bücher.example")?.absoluteString,
      "https://xn--bcher-kva.example/api/v1/oauth/token"
    )
    XCTAssertNil(OutpostAuthStoreCore.normalizeOrigin("https://user%40evil.com"))
    XCTAssertNil(OutpostAuthStoreCore.resolveTokenEndpointURL(instanceUrl: "https://user%40evil.com"))
  }

  func testCustomCAURLSessionFactoryWiredIntoAuthStoreAndLiveIPv6LoopbackRefresh() throws {
    let trusted = try AuthTestTLSFixture.generateCAAndLeaf(in: tempDir, prefix: "auth-trusted")
    let untrusted = try AuthTestTLSFixture.generateCAAndLeaf(in: tempDir, prefix: "auth-untrusted")

    let tlsServer = try LocalTokenTestServer(tlsIdentity: trusted.leafIdentity) { _ in
      (
        200,
        #"{"token_type":"Bearer","access_token":"at_tls_ok","refresh_token":"rt_tls_ok","expires_in":900,"family_id":"fam_tls"}"#
      )
    }
    defer { tlsServer.stop() }

    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let expired = OutpostAuthStoreCore.formatISO8601(now.addingTimeInterval(-60))

    // 1. Pinned custom CA factory succeeds on live HTTPS refresh.
    let pinnedConfig = try OutpostTLSTrustConfiguration(pemString: trusted.caPEM)
    let pinnedFactory = OutpostURLSessionFactory(trustConfiguration: pinnedConfig)
    let pinnedStorage = DriveTestCredentialStorage()
    let pinnedStore = OutpostAuthStoreCore(
      lock: AppGroupFileLock(directoryURL: tempDir.appendingPathComponent("pinned")),
      credentialStorage: pinnedStorage,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: tempDir.appendingPathComponent("pinned")),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: tempDir.appendingPathComponent("pinned")),
      sessionFactory: pinnedFactory,
      clock: { now },
      generateAttemptId: { "attempt-tls-ok" }
    )
    try pinnedStore.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: tlsServer.baseURL,
        clientId: "outpost-mobile",
        familyId: "fam_tls",
        refreshToken: "rt_initial",
        accessToken: "at_expired",
        accessExpiresAt: expired
      )
    )
    let okResult = pinnedStore.refresh()
    XCTAssertEqual(
      okResult,
      .ok(
        accessToken: "at_tls_ok",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(now.addingTimeInterval(900)),
        familyId: "fam_tls"
      )
    )
    XCTAssertEqual(tlsServer.recordedRequests().count, 1)

    // 2. Wrong/untrusted CA rejects TLS before reaching server and reports certificate error (not cancelled).
    let wrongConfig = try OutpostTLSTrustConfiguration(pemString: untrusted.caPEM)
    let wrongFactory = OutpostURLSessionFactory(trustConfiguration: wrongConfig)
    let wrongClient = URLSessionAuthHttpClient(sessionFactory: wrongFactory)
    let tokenURL = try XCTUnwrap(OutpostAuthStoreCore.resolveTokenEndpointURL(instanceUrl: tlsServer.baseURL))
    XCTAssertThrowsError(
      try wrongClient.postForm(
        url: tokenURL,
        headers: [:],
        formFields: [("grant_type", "refresh_token")],
        cancelToken: nil
      )
    ) { error in
      let urlError = error as? URLError
      XCTAssertEqual(
        urlError?.code,
        .serverCertificateUntrusted,
        "Expected URLError.serverCertificateUntrusted, got \(error)"
      )
    }
    XCTAssertEqual(tlsServer.recordedRequests().count, 1, "Rejected TLS handshake must never hit handler")

    // 3. Plain http://[::1] loopback refresh succeeds cleanly end-to-end.
    let ipv6Server = try LocalTokenTestServer(ipv6: true) { _ in
      (
        200,
        #"{"token_type":"Bearer","access_token":"at_v6_ok","refresh_token":"rt_v6_ok","expires_in":900,"family_id":"fam_v6"}"#
      )
    }
    defer { ipv6Server.stop() }

    let v6Store = OutpostAuthStoreCore(
      lock: AppGroupFileLock(directoryURL: tempDir.appendingPathComponent("ipv6")),
      credentialStorage: DriveTestCredentialStorage(),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: tempDir.appendingPathComponent("ipv6")),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: tempDir.appendingPathComponent("ipv6")),
      sessionFactory: OutpostURLSessionFactory(),
      clock: { now },
      generateAttemptId: { "attempt-v6" }
    )
    try v6Store.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: ipv6Server.baseURL,
        clientId: "outpost-mobile",
        familyId: "fam_v6",
        refreshToken: "rt_v6_init",
        accessToken: "at_v6_expired",
        accessExpiresAt: expired
      )
    )
    let v6Result = v6Store.refresh()
    XCTAssertEqual(
      v6Result,
      .ok(
        accessToken: "at_v6_ok",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(now.addingTimeInterval(900)),
        familyId: "fam_v6"
      )
    )
    XCTAssertEqual(ipv6Server.recordedRequests().count, 1)
  }

  // MARK: - Slice 2: OutpostClientProfile, Data Protection Keychain & App Group Startup Probe

  func testClientProfileConstantsDistinguishMobileAndDriveContracts() {
    XCTAssertEqual(OutpostClientProfile.mobile.clientId, "outpost-mobile")
    XCTAssertEqual(OutpostClientProfile.mobile.protocolHeaderName, "X-Outpost-Mobile-Protocol")
    XCTAssertNil(OutpostClientProfile.mobile.protocolFormFieldName)
    XCTAssertEqual(OutpostClientProfile.mobile.defaultDevicePlatform, "ios")
    XCTAssertEqual(OutpostClientProfile.mobile.minProtocolRevisionJSONKey, "min_mobile_protocol_revision")
    XCTAssertEqual(OutpostClientProfile.mobile.defaultFallbackDeviceName, "iOS Device")
    XCTAssertFalse(OutpostClientProfile.mobile.usesDataProtectionKeychain)

    XCTAssertEqual(OutpostClientProfile.drive.clientId, "outpost-drive")
    XCTAssertEqual(OutpostClientProfile.drive.protocolHeaderName, "X-Outpost-Drive-Protocol")
    XCTAssertEqual(OutpostClientProfile.drive.protocolFormFieldName, "drive_protocol_revision")
    XCTAssertEqual(OutpostClientProfile.drive.defaultDevicePlatform, "macos")
    XCTAssertEqual(OutpostClientProfile.drive.minProtocolRevisionJSONKey, "min_drive_protocol_revision")
    XCTAssertEqual(OutpostClientProfile.drive.defaultFallbackDeviceName, "Mac")
    XCTAssertNotEqual(OutpostClientProfile.drive.defaultFallbackDeviceName, "iOS Device")
    XCTAssertTrue(OutpostClientProfile.drive.usesDataProtectionKeychain)
  }

  func testDriveProfileRefreshSendsDriveClientHeadersFormFieldsAndParsesMinDriveProtocolRevision() throws {
    let baseDate = Date(timeIntervalSince1970: 1_800_000_000)
    let expired = OutpostAuthStoreCore.formatISO8601(baseDate.addingTimeInterval(-60))
    let storage = DriveTestCredentialStorage()

    final class RecordingClient: AuthHttpClient, @unchecked Sendable {
      let lock = NSLock()
      var requests: [(headers: [String: String], formFields: [(String, String)])] = []
      var response: AuthHttpResponse

      init(response: AuthHttpResponse) { self.response = response }

      func postForm(
        url: URL,
        headers: [String: String],
        formFields: [(String, String)],
        cancelToken: RefreshCancelToken?
      ) throws -> AuthHttpResponse {
        lock.lock()
        requests.append((headers, formFields))
        let res = response
        lock.unlock()
        return res
      }
    }

    let http = RecordingClient(
      response: AuthHttpResponse(
        statusCode: 200,
        body: Data(#"{"access_token":"at_drive_2","refresh_token":"rt_drive_2","expires_in":900,"family_id":"fam_drive"}"#.utf8)
      )
    )

    let driveDir = tempDir.appendingPathComponent("drive-profile", isDirectory: true)
    let store = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: driveDir),
      credentialStorage: storage,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: driveDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: driveDir),
      httpClient: http,
      clock: { baseDate },
      generateAttemptId: { "attempt-drive-1" }
    )

    try store.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: "https://outpost.example.com",
        clientId: "outpost-drive",
        familyId: "fam_drive",
        refreshToken: "rt_drive_1",
        accessToken: "at_drive_1",
        accessExpiresAt: expired
      )
    )

    let ok = store.refresh(options: RefreshOptions(protocolRevision: 2))
    XCTAssertEqual(
      ok,
      .ok(
        accessToken: "at_drive_2",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(baseDate.addingTimeInterval(900)),
        familyId: "fam_drive"
      )
    )

    let req0 = try XCTUnwrap(http.requests.first)
    XCTAssertEqual(req0.headers["X-Outpost-Drive-Protocol"], "2")
    XCTAssertNil(req0.headers["X-Outpost-Mobile-Protocol"])
    let fields0 = Dictionary(uniqueKeysWithValues: req0.formFields)
    XCTAssertEqual(fields0["client_id"], "outpost-drive")
    XCTAssertEqual(fields0["drive_protocol_revision"], "2")
    XCTAssertEqual(fields0["device_platform"], "macos")
    XCTAssertEqual(fields0["attempt_id"], "attempt-drive-1")

    // 426 app_too_old in .drive mode parses min_drive_protocol_revision (ignoring min_mobile_protocol_revision)
    // and preserves credentials + pending_attempt_id.
    http.response = AuthHttpResponse(
      statusCode: 426,
      body: Data(#"{"error":"app_too_old","min_drive_protocol_revision":5,"min_mobile_protocol_revision":99,"server_version":"1.2.0"}"#.utf8)
    )
    let tooOld = store.refresh(options: RefreshOptions(force: true, protocolRevision: 2))
    XCTAssertEqual(tooOld, .appTooOld(minProtocolRevision: 5, serverVersion: "1.2.0"))
    XCTAssertEqual(tooOld.minProtocolRevision, 5)
    XCTAssertEqual(storage.peek()?.refreshToken, "rt_drive_2")
    XCTAssertEqual(storage.peek()?.pendingAttemptId, "attempt-drive-1")
    XCTAssertTrue(store.getSignInMarker().signedIn)
  }

  func testDriveKeychainSetsDataProtectionAttributeAndSurfacesMissingEntitlementAsConfigurationError() throws {
    final class RecordingKeychainOps: KeychainOperations, @unchecked Sendable {
      let lock = NSLock()
      var lastReadQuery: [String: Any]?
      var lastAddAttributes: [String: Any]?
      var lastUpdateQuery: [String: Any]?
      var lastDeleteQuery: [String: Any]?
      var forcedReadStatus: OSStatus?
      var forcedAddStatus: OSStatus?
      var forcedUpdateStatus: OSStatus?
      var forcedDeleteStatus: OSStatus?
      var storedData: Data?

      func copyMatching(_ query: [String: Any]) -> (OSStatus, Any?) {
        lock.lock()
        defer { lock.unlock() }
        lastReadQuery = query
        if let s = forcedReadStatus { return (s, nil) }
        guard let d = storedData else { return (errSecItemNotFound, nil) }
        return (errSecSuccess, d)
      }

      func update(_ query: [String: Any], attributesToUpdate: [String: Any]) -> OSStatus {
        lock.lock()
        defer { lock.unlock() }
        lastUpdateQuery = query
        if let s = forcedUpdateStatus { return s }
        guard storedData != nil, let d = attributesToUpdate[kSecValueData as String] as? Data else {
          return errSecItemNotFound
        }
        storedData = d
        return errSecSuccess
      }

      func add(_ attributes: [String: Any]) -> OSStatus {
        lock.lock()
        defer { lock.unlock() }
        lastAddAttributes = attributes
        if let s = forcedAddStatus { return s }
        guard let d = attributes[kSecValueData as String] as? Data else { return errSecParam }
        storedData = d
        return errSecSuccess
      }

      func delete(_ query: [String: Any]) -> OSStatus {
        lock.lock()
        defer { lock.unlock() }
        lastDeleteQuery = query
        if let s = forcedDeleteStatus { return s }
        storedData = nil
        return errSecSuccess
      }
    }

    let ops = RecordingKeychainOps()
    let accessGroup = "89YC3TME7T.com.tumbleweedlabs.outpost.drive"
    let driveKeychain = KeychainCredentialStorage(
      accessGroup: accessGroup,
      profile: .drive,
      operations: ops
    )
    let record = AuthCredentialRecord(
      instanceUrl: "https://outpost.example.com",
      clientId: "outpost-drive",
      familyId: "fam_dp",
      refreshToken: "rt_dp",
      accessToken: "at_dp",
      accessExpiresAt: "2026-12-25T00:00:00.000Z"
    )

    // 1. Add, Update, Read, Delete all set kSecUseDataProtectionKeychain = kCFBooleanTrue.
    try driveKeychain.save(record)
    XCTAssertEqual(ops.lastAddAttributes?[kSecUseDataProtectionKeychain as String] as? Bool, true)
    XCTAssertEqual(ops.lastAddAttributes?[kSecAttrAccessGroup as String] as? String, accessGroup)
    XCTAssertEqual(ops.lastAddAttributes?[kSecAttrSynchronizable as String] as? Bool, false)
    XCTAssertEqual(
      ops.lastAddAttributes?[kSecAttrAccessible as String] as? String,
      kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String
    )

    try driveKeychain.save(record.withPendingAttemptId("att-1"))
    XCTAssertEqual(ops.lastUpdateQuery?[kSecUseDataProtectionKeychain as String] as? Bool, true)

    XCTAssertEqual(driveKeychain.read(), .ok(record.withPendingAttemptId("att-1")))
    XCTAssertEqual(ops.lastReadQuery?[kSecUseDataProtectionKeychain as String] as? Bool, true)

    try driveKeychain.clear()
    XCTAssertEqual(ops.lastDeleteQuery?[kSecUseDataProtectionKeychain as String] as? Bool, true)

    // 2. Mobile profile does NOT set kSecUseDataProtectionKeychain and preserves temporary fault on -34018.
    let mobileOps = RecordingKeychainOps()
    let mobileKeychain = KeychainCredentialStorage(
      accessGroup: accessGroup,
      profile: .mobile,
      operations: mobileOps
    )
    mobileOps.forcedReadStatus = errSecMissingEntitlement
    if case .temporarilyUnavailable(let code, _) = mobileKeychain.read() {
      XCTAssertEqual(code, "keychain_\(errSecMissingEntitlement)")
    } else {
      XCTFail("Expected .mobile errSecMissingEntitlement to remain .temporarilyUnavailable")
    }
    XCTAssertNil(mobileOps.lastReadQuery?[kSecUseDataProtectionKeychain as String])

    // 3. Drive profile surfaces errSecMissingEntitlement (-34018) as an actionable configurationError.
    ops.forcedReadStatus = errSecMissingEntitlement
    if case .configurationError(let code, let message) = driveKeychain.read() {
      XCTAssertEqual(code, "keychain_missing_entitlement")
      XCTAssertTrue(message.contains("-34018"))
      XCTAssertTrue(message.contains(accessGroup))
    } else {
      XCTFail("Expected .drive errSecMissingEntitlement to surface .configurationError")
    }

    let driveDir = tempDir.appendingPathComponent("drive-entitlement", isDirectory: true)
    let driveStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: driveDir),
      credentialStorage: driveKeychain,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: driveDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: driveDir)
    )
    if case .configurationError(let code, let message) = driveStore.refresh() {
      XCTAssertEqual(code, "keychain_missing_entitlement")
      XCTAssertTrue(message.contains("-34018"))
    } else {
      XCTFail("Expected driveStore.refresh() to surface .configurationError on -34018")
    }

    // Save & delete also throw dedicated AuthStoreError.keychainMissingEntitlement in .drive mode.
    ops.forcedReadStatus = nil
    ops.forcedUpdateStatus = errSecMissingEntitlement
    XCTAssertThrowsError(try driveKeychain.save(record)) { error in
      guard case AuthStoreError.keychainMissingEntitlement(let group) = error else {
        return XCTFail("Expected keychainMissingEntitlement, got \(error)")
      }
      XCTAssertEqual(group, accessGroup)
    }

    ops.forcedDeleteStatus = errSecMissingEntitlement
    XCTAssertThrowsError(try driveKeychain.clear()) { error in
      guard case AuthStoreError.keychainMissingEntitlement(let group) = error else {
        return XCTFail("Expected keychainMissingEntitlement, got \(error)")
      }
      XCTAssertEqual(group, accessGroup)
    }
  }

  func testDriveStartupProbesRealAppGroupDirectoryReadWriteAccess() throws {
    // 1. Writable App Group directory succeeds, excludes backup, and cleans up temp probe file.
    let writableDir = tempDir.appendingPathComponent("app-group-ok", isDirectory: true)
    let store = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: writableDir),
      credentialStorage: DriveTestCredentialStorage(),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: writableDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: writableDir)
    )
    let probe = try XCTUnwrap(store.appGroupProbeResult)
    XCTAssertTrue(probe.ok)
    XCTAssertEqual(probe.directoryURL?.standardizedFileURL, writableDir.standardizedFileURL)
    let verified = try store.verifyAppGroupAccess()
    XCTAssertTrue(verified.ok)
    let dirValues = try writableDir.resourceValues(forKeys: [.isExcludedFromBackupKey])
    XCTAssertEqual(dirValues.isExcludedFromBackup, true)
    let leftoverProbes = try FileManager.default.contentsOfDirectory(atPath: writableDir.path)
      .filter { $0.contains("outpost-app-group-probe") }
    XCTAssertTrue(leftoverProbes.isEmpty, "Probe temp file must be removed cleanly")

    // 2. Blocked / unwritable App Group path fails the startup probe with actionable diagnostics.
    let blockerFile = tempDir.appendingPathComponent("not-a-directory", isDirectory: false)
    try Data("blocker".utf8).write(to: blockerFile)
    let blockedDir = blockerFile.appendingPathComponent("outpost-auth-store", isDirectory: true)
    let failingStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: blockedDir),
      credentialStorage: DriveTestCredentialStorage(),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: blockedDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: blockedDir)
    )
    let failedProbe = try XCTUnwrap(failingStore.appGroupProbeResult)
    XCTAssertFalse(failedProbe.ok)
    XCTAssertEqual(failedProbe.code, "app_group_io_failed")
    XCTAssertThrowsError(try failingStore.verifyAppGroupAccess()) { error in
      guard case AuthStoreError.appGroupUnavailable(let code, _) = error else {
        return XCTFail("Expected AuthStoreError.appGroupUnavailable, got \(error)")
      }
      XCTAssertEqual(code, "app_group_io_failed")
    }

    // 3. Missing or unexpanded OutpostAppGroup identifier fails cleanly without crashing.
    let missingIdProbe = OutpostAppGroupProbe.probe(appGroupIdentifier: nil)
    XCTAssertFalse(missingIdProbe.ok)
    XCTAssertEqual(missingIdProbe.code, "app_group_not_configured")

    let unexpandedProbe = OutpostAppGroupProbe.probe(appGroupIdentifier: "$(TeamIdentifierPrefix)com.tumbleweedlabs.outpost.drive")
    XCTAssertFalse(unexpandedProbe.ok)
    XCTAssertEqual(unexpandedProbe.code, "app_group_not_configured")

    // 4. Failed App Group startup probe fails closed on readCredentials, refresh, and saveCredentials
    //    (both for unwritable directories and fromBundle with no OutpostAppGroup).
    if case .configurationError(let code, _) = failingStore.readCredentials() {
      XCTAssertEqual(code, "app_group_io_failed")
    } else {
      XCTFail("Expected readCredentials to fail closed with .configurationError")
    }
    if case .configurationError(let code, _) = failingStore.refresh() {
      XCTAssertEqual(code, "app_group_io_failed")
    } else {
      XCTFail("Expected refresh to fail closed with .configurationError")
    }
    XCTAssertThrowsError(
      try failingStore.saveCredentials(
        AuthCredentialRecord(
          instanceUrl: "https://outpost.example.com",
          clientId: "outpost-drive",
          familyId: "fam_blocked",
          refreshToken: "rt_blocked",
          accessToken: "at_blocked",
          accessExpiresAt: "2026-12-25T00:00:00.000Z"
        )
      )
    ) { error in
      guard case AuthStoreError.appGroupUnavailable(let code, _) = error else {
        return XCTFail("Expected AuthStoreError.appGroupUnavailable, got \(error)")
      }
      XCTAssertEqual(code, "app_group_io_failed")
    }

    let missingGroupBundleStore = OutpostAuthStoreCore.fromBundle(.main, profile: .drive)
    XCTAssertEqual(missingGroupBundleStore.appGroupProbeResult?.ok, false)
    if case .configurationError(let code, _) = missingGroupBundleStore.refresh() {
      XCTAssertEqual(code, "app_group_not_configured")
    } else {
      XCTFail("Expected fromBundle(.main, profile: .drive) without App Group to fail closed on refresh()")
    }

    // 5. Nested NSExtension.NSExtensionFileProviderDocumentGroup is resolved in .drive mode
    //    (matching macOS File Provider Info.plist layout), while OutpostAppGroup wins when present.
    let nestedPlist: [String: Any] = [
      "NSExtension": [
        "NSExtensionFileProviderDocumentGroup": "89YC3TME7T.com.tumbleweedlabs.outpost.drive",
      ],
    ]
    XCTAssertEqual(
      OutpostAppGroupProbe.resolveAppGroupIdentifier(in: nestedPlist, profile: .drive),
      "89YC3TME7T.com.tumbleweedlabs.outpost.drive"
    )
    XCTAssertNil(
      OutpostAppGroupProbe.resolveAppGroupIdentifier(in: nestedPlist, profile: .mobile)
    )
    let bothPlist: [String: Any] = [
      "OutpostAppGroup": "89YC3TME7T.top.level",
      "NSExtension": [
        "NSExtensionFileProviderDocumentGroup": "89YC3TME7T.nested",
      ],
    ]
    XCTAssertEqual(
      OutpostAppGroupProbe.resolveAppGroupIdentifier(in: bothPlist, profile: .drive),
      "89YC3TME7T.top.level"
    )
  }

  // MARK: - Slice 3: Durable Pending Revocation Markers on 400 invalid_grant (.drive)

  func testDriveInvalidGrantWritesDurableRevocationMarkerBeforeClearingKeychainForWipeLockAbsentAndUnknown() throws {
    final class SequenceCredentialStorage: CredentialStorage, @unchecked Sendable {
      let lock = NSLock()
      var record: AuthCredentialRecord?
      let onClear: @Sendable () -> Void

      init(onClear: @escaping @Sendable () -> Void) { self.onClear = onClear }

      func read() -> CredentialReadResult {
        lock.lock()
        defer { lock.unlock() }
        return record.map { .ok($0) } ?? .empty
      }

      func save(_ record: AuthCredentialRecord) throws {
        lock.lock()
        self.record = record
        lock.unlock()
      }

      func clear() throws {
        onClear()
        lock.lock()
        record = nil
        lock.unlock()
      }
    }

    final class SpyRevocationMarkerStorage: PendingRevocationMarkerStorage, @unchecked Sendable {
      let inner: FilePendingRevocationMarkerStorage
      let onWrite: @Sendable (PendingRevocationMarker) throws -> Void

      init(inner: FilePendingRevocationMarkerStorage, onWrite: @escaping @Sendable (PendingRevocationMarker) throws -> Void) {
        self.inner = inner
        self.onWrite = onWrite
      }

      func read() -> PendingRevocationMarker? { inner.read() }

      func write(_ marker: PendingRevocationMarker) throws {
        try onWrite(marker)
        try inner.write(marker)
      }

      func clear() throws { try inner.clear() }
    }

    final class FixedResponseClient: AuthHttpClient, @unchecked Sendable {
      let response: AuthHttpResponse
      init(_ response: AuthHttpResponse) { self.response = response }
      func postForm(url: URL, headers: [String: String], formFields: [(String, String)], cancelToken: RefreshCancelToken?) throws -> AuthHttpResponse {
        response
      }
    }

    let cases: [(name: String, body: String, expected: DriveRevocationAction)] = [
      ("wipe", #"{"error":"invalid_grant","revocation_action":"wipe","error_description":"Device remotely signed out"}"#, .wipe),
      ("lock", #"{"error":"invalid_grant","revocation_action":"lock","error_description":"Password changed"}"#, .lock),
      ("absent", #"{"error":"invalid_grant","error_description":"Expired revocation horizon"}"#, .lock),
      ("unknown", #"{"error":"invalid_grant","revocation_action":"future_mode"}"#, .lock),
    ]

    let baseDate = Date(timeIntervalSince1970: 1_800_000_000)
    let expired = OutpostAuthStoreCore.formatISO8601(baseDate.addingTimeInterval(-60))

    final class EventLog: @unchecked Sendable {
      private let lock = NSLock()
      private var values: [String] = []

      func append(_ value: String) {
        lock.lock()
        values.append(value)
        lock.unlock()
      }

      func snapshot() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return values
      }
    }

    for tc in cases {
      let caseDir = tempDir.appendingPathComponent("rev-\(tc.name)", isDirectory: true)
      let eventLog = EventLog()

      let fileMarkerStorage = FilePendingRevocationMarkerStorage(directoryURL: caseDir)
      let spyRevStorage = SpyRevocationMarkerStorage(inner: fileMarkerStorage) { _ in
        eventLog.append("write_revocation_marker")
      }
      let credStorage = SequenceCredentialStorage {
        eventLog.append("clear_keychain")
      }

      let store = OutpostAuthStoreCore(
        profile: .drive,
        lock: AppGroupFileLock(directoryURL: caseDir),
        credentialStorage: credStorage,
        signInMarkerStorage: FileSignInMarkerStorage(directoryURL: caseDir),
        installMarkerStorage: FileInstallMarkerStorage(directoryURL: caseDir),
        pendingRevocationStorage: spyRevStorage,
        httpClient: FixedResponseClient(AuthHttpResponse(statusCode: 400, body: Data(tc.body.utf8))),
        clock: { baseDate },
        generateAttemptId: { "attempt-rev-\(tc.name)" }
      )

      try store.saveCredentials(
        AuthCredentialRecord(
          instanceUrl: "https://outpost.example.com",
          clientId: "outpost-drive",
          familyId: "fam_\(tc.name)",
          refreshToken: "rt_dead",
          accessToken: "at_expired",
          accessExpiresAt: expired
        ),
        userId: "usr_alice"
      )

      let result = store.refresh()
      XCTAssertEqual(result, .revoked(action: tc.expected), "Case \(tc.name)")

      // Prove durable write strictly precedes Keychain credential clear.
      XCTAssertEqual(eventLog.snapshot(), ["write_revocation_marker", "clear_keychain"], "Case \(tc.name)")
      XCTAssertEqual(credStorage.read(), .empty, "Case \(tc.name)")
      XCTAssertFalse(store.getSignInMarker().signedIn, "Case \(tc.name)")

      // Verify persisted marker on disk, backup exclusion, and no leftover temp files.
      let marker = try XCTUnwrap(store.getPendingRevocationMarker(), "Case \(tc.name)")
      XCTAssertEqual(marker.schemaVersion, 1)
      XCTAssertEqual(marker.action, tc.expected)
      XCTAssertEqual(marker.instanceUrl, "https://outpost.example.com")
      XCTAssertEqual(marker.familyId, "fam_\(tc.name)")
      XCTAssertEqual(marker.userId, "usr_alice")
      XCTAssertEqual(marker.errorCode, "invalid_grant")

      let values = try fileMarkerStorage.fileURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
      XCTAssertEqual(values.isExcludedFromBackup, true)
      let tmpFiles = try FileManager.default.contentsOfDirectory(atPath: caseDir.path)
        .filter { $0.hasSuffix(".tmp") }
      XCTAssertTrue(tmpFiles.isEmpty)

      // Explicit clearCredentials() must not erase the pending revocation marker;
      // only clearPendingRevocationMarker() clears it after teardown completes.
      try store.clearCredentials()
      XCTAssertEqual(store.getPendingRevocationMarker(), marker)
      try store.clearPendingRevocationMarker()
      XCTAssertNil(store.getPendingRevocationMarker())
    }
  }

  func testDriveInvalidGrantPreservesKeychainIfPendingRevocationMarkerWriteFailsAndMobileIgnoresRevocationAction() throws {
    final class FailingRevocationStorage: PendingRevocationMarkerStorage, @unchecked Sendable {
      func read() -> PendingRevocationMarker? { nil }
      func write(_ marker: PendingRevocationMarker) throws {
        throw AuthStoreError.markerWriteFailed("disk full")
      }
      func clear() throws {}
    }

    final class FixedResponseClient: AuthHttpClient, @unchecked Sendable {
      let response: AuthHttpResponse
      init(_ response: AuthHttpResponse) { self.response = response }
      func postForm(url: URL, headers: [String: String], formFields: [(String, String)], cancelToken: RefreshCancelToken?) throws -> AuthHttpResponse {
        response
      }
    }

    let baseDate = Date(timeIntervalSince1970: 1_800_000_000)
    let expired = OutpostAuthStoreCore.formatISO8601(baseDate.addingTimeInterval(-60))
    let wipeBody = Data(#"{"error":"invalid_grant","revocation_action":"wipe"}"#.utf8)

    // 1. Marker write failure MUST NOT clear Keychain credentials so the wipe instruction is never lost.
    let failDir = tempDir.appendingPathComponent("rev-write-fail", isDirectory: true)
    let driveCreds = DriveTestCredentialStorage()
    let failingStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: failDir),
      credentialStorage: driveCreds,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: failDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: failDir),
      pendingRevocationStorage: FailingRevocationStorage(),
      httpClient: FixedResponseClient(AuthHttpResponse(statusCode: 400, body: wipeBody)),
      clock: { baseDate }
    )
    try failingStore.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: "https://outpost.example.com",
        clientId: "outpost-drive",
        familyId: "fam_fail",
        refreshToken: "rt_keep",
        accessToken: "at_expired",
        accessExpiresAt: expired
      )
    )
    if case .transientError(_, let status, let code) = failingStore.refresh() {
      XCTAssertEqual(status, 400)
      XCTAssertEqual(code, "revocation_marker_write_failed")
    } else {
      XCTFail("Expected transientError(revocation_marker_write_failed)")
    }
    XCTAssertEqual(driveCreds.peek()?.refreshToken, "rt_keep")
    XCTAssertTrue(failingStore.getSignInMarker().signedIn)

    // 2. Mobile profile preserves single-wipe terminalRejected and never writes a Drive revocation marker.
    let mobileDir = tempDir.appendingPathComponent("rev-mobile", isDirectory: true)
    let mobileCreds = DriveTestCredentialStorage()
    let mobileRevStorage = FilePendingRevocationMarkerStorage(directoryURL: mobileDir)
    let mobileStore = OutpostAuthStoreCore(
      profile: .mobile,
      lock: AppGroupFileLock(directoryURL: mobileDir),
      credentialStorage: mobileCreds,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: mobileDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: mobileDir),
      pendingRevocationStorage: mobileRevStorage,
      httpClient: FixedResponseClient(AuthHttpResponse(statusCode: 400, body: Data(#"{"error":"invalid_grant","revocation_action":"lock"}"#.utf8))),
      clock: { baseDate }
    )
    try mobileStore.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: "https://outpost.example.com",
        clientId: "outpost-mobile",
        familyId: "fam_mob",
        refreshToken: "rt_mob",
        accessToken: "at_expired",
        accessExpiresAt: expired
      )
    )
    if case .terminalRejected(let reason, let code, _) = mobileStore.refresh() {
      XCTAssertEqual(reason, .refreshRejected)
      XCTAssertEqual(code, "invalid_grant")
    } else {
      XCTFail("Expected .mobile to return .terminalRejected")
    }
    XCTAssertNil(mobileCreds.peek())
    XCTAssertNil(mobileRevStorage.read())
  }

  func testDriveRevocationPropagatesToSecondProcessBlocksSignInUntilClearedNeverDowngradesWipeAndDetectsCorruptMarker() throws {
    final class FixedResponseClient: AuthHttpClient, @unchecked Sendable {
      let response: AuthHttpResponse
      init(_ response: AuthHttpResponse) { self.response = response }
      func postForm(url: URL, headers: [String: String], formFields: [(String, String)], cancelToken: RefreshCancelToken?) throws -> AuthHttpResponse {
        response
      }
    }

    let baseDate = Date(timeIntervalSince1970: 1_800_000_000)
    let expired = OutpostAuthStoreCore.formatISO8601(baseDate.addingTimeInterval(-60))
    let sharedDir = tempDir.appendingPathComponent("rev-multi-proc", isDirectory: true)
    let sharedCreds = DriveTestCredentialStorage()

    let processA = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: sharedDir),
      credentialStorage: sharedCreds,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: sharedDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: sharedDir),
      httpClient: FixedResponseClient(
        AuthHttpResponse(statusCode: 400, body: Data(#"{"error":"invalid_grant","revocation_action":"wipe"}"#.utf8))
      ),
      clock: { baseDate }
    )
    let processB = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: sharedDir),
      credentialStorage: sharedCreds,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: sharedDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: sharedDir),
      httpClient: FixedResponseClient(
        AuthHttpResponse(statusCode: 400, body: Data(#"{"error":"invalid_grant","revocation_action":"lock"}"#.utf8))
      ),
      clock: { baseDate }
    )

    let rec1 = AuthCredentialRecord(
      instanceUrl: "https://outpost.example.com",
      clientId: "outpost-drive",
      familyId: "fam_1",
      refreshToken: "rt_1",
      accessToken: "at_1",
      accessExpiresAt: expired
    )
    try processA.saveCredentials(rec1, userId: "usr_alice")

    // Process A revokes with wipe and clears Keychain.
    XCTAssertEqual(processA.refresh(), .revoked(action: .wipe))

    // Process B (seeing empty Keychain) still observes .revoked(action: .wipe) instead of .noCredentials!
    XCTAssertEqual(processB.refresh(), .revoked(action: .wipe))

    // Saving new credentials while the wipe marker is unprocessed is refused!
    let rec2 = AuthCredentialRecord(
      instanceUrl: "https://outpost.example.com",
      clientId: "outpost-drive",
      familyId: "fam_2",
      refreshToken: "rt_2",
      accessToken: "at_2",
      accessExpiresAt: expired
    )
    XCTAssertThrowsError(try processB.saveCredentials(rec2, userId: "usr_alice")) { error in
      XCTAssertEqual(error as? AuthStoreError, .pendingRevocationUnprocessed(action: .wipe))
    }

    // Even if credentials were injected directly beneath the store and a later refresh returns "lock"
    // for a different family, an unprocessed .wipe marker is NEVER downgraded to .lock.
    try sharedCreds.save(rec2)
    XCTAssertEqual(processB.refresh(), .revoked(action: .wipe))
    XCTAssertEqual(processB.getPendingRevocationMarker()?.action, .wipe)

    // Once processed and cleared, fresh sign-in succeeds, and non-invalid_grant definitive errors
    // (e.g. invalid_client) also write a durable safe .lock marker in .drive mode.
    try processB.clearPendingRevocationMarker()
    let invalidClientStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: sharedDir),
      credentialStorage: sharedCreds,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: sharedDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: sharedDir),
      httpClient: FixedResponseClient(
        AuthHttpResponse(statusCode: 400, body: Data(#"{"error":"invalid_client"}"#.utf8))
      ),
      clock: { baseDate }
    )
    try invalidClientStore.saveCredentials(rec2, userId: "usr_alice")
    XCTAssertEqual(invalidClientStore.refresh(), .revoked(action: .lock))
    XCTAssertEqual(invalidClientStore.getPendingRevocationMarker()?.errorCode, "invalid_client")

    // A corrupted revocation marker on disk surfaces .corrupted and fails closed (never treated as .none).
    let markerURL = FilePendingRevocationMarkerStorage(directoryURL: sharedDir).fileURL
    try Data("{corrupted-json".utf8).write(to: markerURL, options: [.atomic])
    if case .corrupted = processB.readPendingRevocationMarkerStatus() {
      // expected
    } else {
      XCTFail("Expected .corrupted status for malformed revocation marker")
    }
    if case .configurationError(let code, _) = processB.refresh() {
      XCTAssertEqual(code, "pending_revocation_corrupted")
    } else {
      XCTFail("Expected refresh to fail closed on corrupted pending revocation marker")
    }
    XCTAssertThrowsError(try processB.saveCredentials(rec2)) { error in
      guard case AuthStoreError.pendingRevocationCorrupted = error else {
        return XCTFail("Expected AuthStoreError.pendingRevocationCorrupted, got \(error)")
      }
    }
  }
}
