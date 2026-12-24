import Foundation
import Network
import OutpostAuthStoreCore
import OutpostDriveMacCore
import Security
import XCTest

/// Generates ephemeral X.509 test certificates and PKCS#12 identities using `openssl`
/// for real custom-CA TLS verification in `CoreTests`.
enum CoreEphemeralTLSFixture {
  struct GeneratedCerts {
    let caPEM: String
    let serverIdentity: SecIdentity
    let serverCertDER: Data
    let caCertDER: Data
  }

  static func generateCAAndLeaf(
    in directory: URL,
    prefix: String,
    leafSAN: String = "IP:127.0.0.1,DNS:localhost",
    caSAN: String = "IP:127.0.0.1,DNS:localhost"
  ) throws -> (ca: GeneratedCerts, leaf: GeneratedCerts) {
    let fm = FileManager.default
    try fm.createDirectory(at: directory, withIntermediateDirectories: true)

    let caKeyURL = directory.appendingPathComponent("\(prefix)-ca-key.pem")
    let caCertURL = directory.appendingPathComponent("\(prefix)-ca-cert.pem")
    let caCfgURL = directory.appendingPathComponent("\(prefix)-ca.cnf")
    let caP12URL = directory.appendingPathComponent("\(prefix)-ca.p12")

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
    CN = Outpost Core Test CA \(prefix)

    [v3_ca]
    basicConstraints = critical,CA:TRUE
    keyUsage = critical,keyCertSign,cRLSign,digitalSignature,keyEncipherment
    extendedKeyUsage = serverAuth
    subjectKeyIdentifier = hash
    subjectAltName = \(caSAN)
    """
    try caConfig.write(to: caCfgURL, atomically: true, encoding: .utf8)

    try runOpenSSL([
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", caKeyURL.path,
      "-out", caCertURL.path,
      "-days", "7",
      "-sha256",
      "-config", caCfgURL.path,
      "-extensions", "v3_ca",
    ])

    let leafConfig = """
    [req]
    distinguished_name = req_dn
    req_extensions = v3_req
    prompt = no

    [req_dn]
    CN = outpost-core-test-\(prefix)

    [v3_req]
    basicConstraints = critical,CA:FALSE
    keyUsage = critical,digitalSignature,keyEncipherment
    extendedKeyUsage = serverAuth
    subjectAltName = \(leafSAN)
    """
    try leafConfig.write(to: leafCfgURL, atomically: true, encoding: .utf8)

    try runOpenSSL([
      "req", "-newkey", "rsa:2048", "-nodes",
      "-keyout", leafKeyURL.path,
      "-out", leafCsrURL.path,
      "-config", leafCfgURL.path,
    ])

    try runOpenSSL([
      "x509", "-req",
      "-in", leafCsrURL.path,
      "-CA", caCertURL.path,
      "-CAkey", caKeyURL.path,
      "-CAcreateserial",
      "-out", leafCertURL.path,
      "-days", "7",
      "-sha256",
      "-extfile", leafCfgURL.path,
      "-extensions", "v3_req",
    ])

    try runOpenSSL([
      "pkcs12", "-export",
      "-inkey", caKeyURL.path,
      "-in", caCertURL.path,
      "-passout", "pass:testpass",
      "-out", caP12URL.path,
    ])

    try runOpenSSL([
      "pkcs12", "-export",
      "-inkey", leafKeyURL.path,
      "-in", leafCertURL.path,
      "-certfile", caCertURL.path,
      "-passout", "pass:testpass",
      "-out", leafP12URL.path,
    ])

    let caPEM = try String(contentsOf: caCertURL, encoding: .utf8)
    let leafPEM = try String(contentsOf: leafCertURL, encoding: .utf8)
    let caDER = try firstPEMToDER(caPEM)
    let leafDER = try firstPEMToDER(leafPEM)
    let caIdentity = try loadIdentity(fromP12: caP12URL, password: "testpass")
    let leafIdentity = try loadIdentity(fromP12: leafP12URL, password: "testpass")

    return (
      ca: GeneratedCerts(caPEM: caPEM, serverIdentity: caIdentity, serverCertDER: caDER, caCertDER: caDER),
      leaf: GeneratedCerts(caPEM: caPEM, serverIdentity: leafIdentity, serverCertDER: leafDER, caCertDER: caDER)
    )
  }

  private static func loadIdentity(fromP12 url: URL, password: String) throws -> SecIdentity {
    let data = try Data(contentsOf: url)
    var items: CFArray?
    let status = SecPKCS12Import(
      data as CFData,
      [kSecImportExportPassphrase as String: password] as CFDictionary,
      &items
    )
    guard status == errSecSuccess,
          let array = items as? [[String: Any]],
          let first = array.first,
          let identityValue = first[kSecImportItemIdentity as String] else {
      throw NSError(
        domain: NSOSStatusErrorDomain,
        code: Int(status),
        userInfo: [NSLocalizedDescriptionKey: "SecPKCS12Import failed with status \(status)"]
      )
    }
    return (identityValue as! SecIdentity)
  }

  private static func firstPEMToDER(_ pem: String) throws -> Data {
    let lines = pem
      .components(separatedBy: .newlines)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty && !$0.hasPrefix("-----") }
    guard let data = Data(base64Encoded: lines.joined()) else {
      throw NSError(domain: "CoreEphemeralTLSFixture", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid PEM"])
    }
    return data
  }

  private static func runOpenSSL(_ arguments: [String]) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    process.arguments = ["openssl"] + arguments
    let stderr = Pipe()
    process.standardError = stderr
    process.standardOutput = Pipe()
    try process.run()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else {
      let errData = stderr.fileHandleForReading.readDataToEndOfFile()
      let errText = String(data: errData, encoding: .utf8) ?? ""
      throw NSError(
        domain: "CoreEphemeralTLSFixture",
        code: Int(process.terminationStatus),
        userInfo: [NSLocalizedDescriptionKey: "openssl failed (\(process.terminationStatus)): \(errText)"]
      )
    }
  }
}

/// Controllable in-process HTTP/1.1 + optional TLS loopback server built on `NWListener`.
/// Uses event-driven semaphores/callbacks — zero `Thread.sleep` waits.
final class CoreTestHTTPServer: @unchecked Sendable {
  struct Request: Sendable {
    let method: String
    let target: String
    let headers: [String: String]
    let body: Data

    func header(_ name: String) -> String? {
      let lower = name.lowercased()
      for (k, v) in headers where k.lowercased() == lower {
        return v
      }
      return nil
    }

    func formFields() -> [String: String] {
      guard let text = String(data: body, encoding: .utf8) else { return [:] }
      var result: [String: String] = [:]
      for pair in text.split(separator: "&") {
        let parts = pair.split(separator: "=", maxSplits: 1)
        let key = String(parts[0]).removingPercentEncoding ?? String(parts[0])
        let value = parts.count > 1 ? (String(parts[1]).removingPercentEncoding ?? String(parts[1])) : ""
        result[key] = value
      }
      return result
    }
  }

  enum ResponseAction {
    case simple(status: Int, headers: [String: String] = [:], body: Data = Data())
    case json(status: Int, object: [String: Any], headers: [String: String] = [:])
    case custom(@Sendable (Request, NWConnection, @escaping @Sendable () -> Void) -> Void)
  }

  private let listener: NWListener
  private let queue = DispatchQueue(label: "com.tumbleweedlabs.outpost.core-test-http-server", attributes: .concurrent)
  private let handler: @Sendable (Request) -> ResponseAction
  private let connectionsLock = NSLock()
  private var activeConnections: [ObjectIdentifier: NWConnection] = [:]

  private(set) var port: UInt16 = 0
  let scheme: String
  let hostLiteral: String

  var baseURLString: String {
    "\(scheme)://\(hostLiteral):\(port)"
  }

  init(
    ipv6: Bool = false,
    tlsIdentity: SecIdentity? = nil,
    handler: @escaping @Sendable (Request) -> ResponseAction
  ) throws {
    self.handler = handler
    self.scheme = tlsIdentity == nil ? "http" : "https"
    self.hostLiteral = ipv6 ? "[::1]" : "127.0.0.1"

    let tcpOptions = NWProtocolTCP.Options()
    let parameters: NWParameters
    if let tlsIdentity {
      let tlsOptions = NWProtocolTLS.Options()
      guard let secIdentity = sec_identity_create(tlsIdentity) else {
        throw NSError(domain: "CoreTestHTTPServer", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to create sec_identity"])
      }
      sec_protocol_options_set_local_identity(tlsOptions.securityProtocolOptions, secIdentity)
      parameters = NWParameters(tls: tlsOptions, tcp: tcpOptions)
    } else {
      parameters = NWParameters(tls: nil, tcp: tcpOptions)
    }
    parameters.allowLocalEndpointReuse = true
    parameters.requiredLocalEndpoint = .hostPort(
      host: ipv6 ? .ipv6(.loopback) : .ipv4(.loopback),
      port: .any
    )

    let listener = try NWListener(using: parameters)
    self.listener = listener

    let readySem = DispatchSemaphore(value: 0)
    final class ReadyBox: @unchecked Sendable {
      let lock = NSLock()
      var readyError: Error?
      var resolvedPort: UInt16 = 0
      var signalled = false
    }
    let readyBox = ReadyBox()

    listener.stateUpdateHandler = { state in
      readyBox.lock.lock()
      defer { readyBox.lock.unlock() }
      guard !readyBox.signalled else { return }
      switch state {
      case .ready:
        readyBox.resolvedPort = listener.port?.rawValue ?? 0
        readyBox.signalled = true
        readySem.signal()
      case .failed(let err):
        readyBox.readyError = err
        readyBox.signalled = true
        readySem.signal()
      default:
        break
      }
    }

    listener.newConnectionHandler = { [weak self] connection in
      self?.handleConnection(connection)
    }

    listener.start(queue: queue)
    guard readySem.wait(timeout: .now() + 5.0) == .success else {
      listener.cancel()
      throw NSError(domain: "CoreTestHTTPServer", code: 2, userInfo: [NSLocalizedDescriptionKey: "Timed out starting local HTTP server"])
    }
    if let readyError = readyBox.readyError {
      listener.cancel()
      throw readyError
    }
    self.port = readyBox.resolvedPort
  }

  deinit {
    stop()
  }

  func stop() {
    listener.cancel()
    connectionsLock.lock()
    let conns = Array(activeConnections.values)
    activeConnections.removeAll()
    connectionsLock.unlock()
    for conn in conns {
      conn.cancel()
    }
  }

  private func handleConnection(_ connection: NWConnection) {
    let id = ObjectIdentifier(connection)
    connectionsLock.lock()
    activeConnections[id] = connection
    connectionsLock.unlock()

    connection.stateUpdateHandler = { [weak self] state in
      if case .cancelled = state {
        self?.removeConnection(id)
      } else if case .failed = state {
        self?.removeConnection(id)
      }
    }
    connection.start(queue: queue)
    readRequest(on: connection, buffer: Data())
  }

  private func removeConnection(_ id: ObjectIdentifier) {
    connectionsLock.lock()
    activeConnections.removeValue(forKey: id)
    connectionsLock.unlock()
  }

  private func readRequest(on connection: NWConnection, buffer: Data) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, error in
      guard let self else { return }
      var nextBuffer = buffer
      if let data, !data.isEmpty {
        nextBuffer.append(data)
      }

      if let parsed = Self.tryParseHTTPRequest(nextBuffer) {
        self.dispatchRequest(parsed, on: connection)
        return
      }

      if isComplete || error != nil {
        connection.cancel()
        return
      }

      self.readRequest(on: connection, buffer: nextBuffer)
    }
  }

  private func dispatchRequest(_ request: Request, on connection: NWConnection) {
    let finish: @Sendable () -> Void = {
      connection.send(content: nil, isComplete: true, completion: .contentProcessed { _ in
        connection.cancel()
      })
    }

    switch handler(request) {
    case .simple(let status, let headers, let body):
      let raw = Self.formatHTTPResponse(status: status, headers: headers, body: body)
      connection.send(content: raw, isComplete: true, completion: .contentProcessed { _ in
        connection.cancel()
      })
    case .json(let status, let object, let headers):
      let body = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
      var merged = headers
      merged["Content-Type"] = "application/json"
      let raw = Self.formatHTTPResponse(status: status, headers: merged, body: body)
      connection.send(content: raw, isComplete: true, completion: .contentProcessed { _ in
        connection.cancel()
      })
    case .custom(let customHandler):
      customHandler(request, connection, finish)
    }
  }

  static func formatHTTPResponse(status: Int, headers: [String: String], body: Data) -> Data {
    var head = "HTTP/1.1 \(status) \(reasonPhrase(status))\r\n"
    var merged = headers
    if !merged.keys.contains(where: { $0.lowercased() == "content-length" }) {
      merged["Content-Length"] = String(body.count)
    }
    merged["Connection"] = "close"
    for (k, v) in merged.sorted(by: { $0.key < $1.key }) {
      head += "\(k): \(v)\r\n"
    }
    head += "\r\n"
    var out = Data(head.utf8)
    out.append(body)
    return out
  }

  private static func reasonPhrase(_ status: Int) -> String {
    switch status {
    case 200: return "OK"
    case 201: return "Created"
    case 204: return "No Content"
    case 400: return "Bad Request"
    case 401: return "Unauthorized"
    case 403: return "Forbidden"
    case 404: return "Not Found"
    case 426: return "Upgrade Required"
    case 500: return "Internal Server Error"
    case 503: return "Service Unavailable"
    default: return "Status"
    }
  }

  private static func tryParseHTTPRequest(_ data: Data) -> Request? {
    let delimiter = Data("\r\n\r\n".utf8)
    guard let headerEndRange = data.range(of: delimiter) else {
      return nil
    }
    let headerData = data[..<headerEndRange.lowerBound]
    guard let headerText = String(data: headerData, encoding: .utf8) else {
      return nil
    }
    let lines = headerText.components(separatedBy: "\r\n")
    guard let requestLine = lines.first else { return nil }
    let parts = requestLine.split(separator: " ", maxSplits: 2)
    guard parts.count >= 2 else { return nil }
    let method = String(parts[0])
    let target = String(parts[1])

    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
      guard let colon = line.firstIndex(of: ":") else { continue }
      let key = line[..<colon].trimmingCharacters(in: .whitespaces)
      let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      headers[key] = val
    }

    let bodyStart = headerEndRange.upperBound
    let bodySlice = data[bodyStart...]

    if let contentLengthStr = headers.first(where: { $0.key.lowercased() == "content-length" })?.value,
       let expectedLength = Int(contentLengthStr) {
      guard bodySlice.count >= expectedLength else {
        return nil
      }
      return Request(
        method: method,
        target: target,
        headers: headers,
        body: Data(bodySlice.prefix(expectedLength))
      )
    }

    return Request(method: method, target: target, headers: headers, body: Data(bodySlice))
  }
}

/// Thread-safe in-memory credential storage for fast deterministic `CoreTests`.
final class InMemoryCredentialStorage: CredentialStorage, @unchecked Sendable {
  private let lock = NSLock()
  var result: CredentialReadResult = .empty
  var saveError: Error?
  var clearError: Error?
  private(set) var clearCallCount = 0

  func read() -> CredentialReadResult {
    lock.lock()
    defer { lock.unlock() }
    return result
  }

  func save(_ record: AuthCredentialRecord) throws {
    lock.lock()
    defer { lock.unlock() }
    if let saveError { throw saveError }
    result = .ok(record)
  }

  func clear() throws {
    lock.lock()
    defer { lock.unlock() }
    clearCallCount += 1
    if let clearError { throw clearError }
    result = .empty
  }
}

/// Thread-safe recording URL / browser opener for zero-side-effect tests.
final class RecordingDriveURLOpener: DriveURLOpening, @unchecked Sendable {
  private let lock = NSLock()
  private(set) var openedURLs: [URL] = []
  var shouldSucceed = true
  var onOpen: (@Sendable (URL) -> Void)?

  func open(_ url: URL) -> Bool {
    lock.lock()
    openedURLs.append(url)
    let ok = shouldSucceed
    let hook = onOpen
    lock.unlock()
    hook?(url)
    return ok
  }
}
