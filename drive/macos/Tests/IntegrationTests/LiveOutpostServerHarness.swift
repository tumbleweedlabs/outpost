import CryptoKit
import Darwin
import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveCLICore
import OutpostDriveFileProviderAdapter
import OutpostDriveMacCore
import OutpostFileProviderCore
import OutpostTusCore
import SQLite3
import UniformTypeIdentifiers
import XCTest

// MARK: - CI Requirement & Binary Discovery

enum LiveOutpostIntegrationError: Error, LocalizedError {
  case missingRequiredBinary(envVar: String, detail: String)
  case processStartFailed(String)
  case httpFailure(String)
  case sqliteFailure(String)
  case timeout(String)

  var errorDescription: String? {
    switch self {
    case .missingRequiredBinary(let envVar, let detail):
      return "Required live integration binary \(envVar) unavailable: \(detail)"
    case .processStartFailed(let detail):
      return "Failed to start live integration server process: \(detail)"
    case .httpFailure(let detail):
      return "Live integration HTTP helper failed: \(detail)"
    case .sqliteFailure(let detail):
      return "SQLite helper failed: \(detail)"
    case .timeout(let detail):
      return "Timed out waiting for observable integration event: \(detail)"
    }
  }
}

enum LiveOutpostBinaryResolver {
  static func isCIOrRequired(environment: [String: String] = ProcessInfo.processInfo.environment) -> Bool {
    let ci = (environment["CI"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if ci == "true" || ci == "1" || ci == "yes" {
      return true
    }
    let req = (environment["OUTPOST_INTEGRATION_REQUIRED"] ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
    return req == "true" || req == "1" || req == "yes"
  }

  /// Resolves `OUTPOST_BIN` (and optionally `OUTPOST_FAKES3_BIN`).
  /// - In CI (or when `OUTPOST_INTEGRATION_REQUIRED=1`): fails hard with `XCTFail` and throws.
  /// - Locally when unset: throws `XCTSkip` cleanly.
  static func resolveBinaryPath(
    envVar: String,
    environment: [String: String] = ProcessInfo.processInfo.environment,
    file: StaticString = #filePath,
    line: UInt = #line
  ) throws -> String {
    let raw = environment[envVar]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if raw.isEmpty {
      if isCIOrRequired(environment: environment) {
        let msg = "\(envVar) is unset while CI/OUTPOST_INTEGRATION_REQUIRED is active. Build ./cmd/outpost and ./cmd/outpost-fakes3 before running IntegrationTests."
        XCTFail(msg, file: file, line: line)
        throw LiveOutpostIntegrationError.missingRequiredBinary(envVar: envVar, detail: msg)
      }
      throw XCTSkip("\(envVar) not set; set \(envVar) or run ./drive/macos/ci/01-macos-build-and-test.sh to run live Go server IntegrationTests.")
    }
    guard FileManager.default.isExecutableFile(atPath: raw) else {
      let msg = "\(envVar) points to a missing or non-executable binary: \(raw)"
      XCTFail(msg, file: file, line: line)
      throw LiveOutpostIntegrationError.missingRequiredBinary(envVar: envVar, detail: msg)
    }
    return raw
  }
}

// MARK: - Ephemeral PKI (Self-Signed PEM CA + SAN Leaf)

struct EphemeralTestPKI: Sendable {
  let caCertURL: URL
  let serverCertURL: URL
  let serverKeyURL: URL
  let caPEMData: Data

  static func generate(in directory: URL) throws -> EphemeralTestPKI {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let caKeyURL = directory.appendingPathComponent("ca.key")
    let caCertURL = directory.appendingPathComponent("ca.pem")
    let caConfigURL = directory.appendingPathComponent("ca.cnf")
    let serverKeyURL = directory.appendingPathComponent("server.key")
    let serverCSRURL = directory.appendingPathComponent("server.csr")
    let serverCertURL = directory.appendingPathComponent("server.crt")
    let extConfigURL = directory.appendingPathComponent("leaf-ext.cnf")

    let caConfig = """
    [req]
    distinguished_name = dn
    x509_extensions = v3_ca
    prompt = no
    [dn]
    CN = Outpost macOS Integration Test CA
    [v3_ca]
    basicConstraints = critical,CA:TRUE
    keyUsage = critical,keyCertSign,cRLSign
    subjectKeyIdentifier = hash
    authorityKeyIdentifier = keyid:always,issuer
    """
    try caConfig.write(to: caConfigURL, atomically: true, encoding: .utf8)

    let extConfig = """
    basicConstraints=CA:FALSE
    keyUsage=digitalSignature,keyEncipherment
    extendedKeyUsage=serverAuth
    subjectKeyIdentifier=hash
    authorityKeyIdentifier=keyid,issuer
    subjectAltName=IP:127.0.0.1,DNS:localhost
    """
    try extConfig.write(to: extConfigURL, atomically: true, encoding: .utf8)

    try runOpenSSL([
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", caKeyURL.path,
      "-out", caCertURL.path,
      "-days", "2",
      "-config", caConfigURL.path,
    ])
    try runOpenSSL([
      "req", "-newkey", "rsa:2048", "-nodes",
      "-keyout", serverKeyURL.path,
      "-out", serverCSRURL.path,
      "-subj", "/CN=127.0.0.1",
    ])
    try runOpenSSL([
      "x509", "-req",
      "-in", serverCSRURL.path,
      "-CA", caCertURL.path,
      "-CAkey", caKeyURL.path,
      "-CAcreateserial",
      "-out", serverCertURL.path,
      "-days", "2",
      "-extfile", extConfigURL.path,
    ])

    let pemData = try Data(contentsOf: caCertURL)
    return EphemeralTestPKI(
      caCertURL: caCertURL,
      serverCertURL: serverCertURL,
      serverKeyURL: serverKeyURL,
      caPEMData: pemData
    )
  }

  private static func runOpenSSL(_ arguments: [String]) throws {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
    proc.arguments = arguments
    let errPipe = Pipe()
    proc.standardInput = FileHandle.nullDevice
    proc.standardOutput = FileHandle.nullDevice
    proc.standardError = errPipe
    try proc.run()
    let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
    proc.waitUntilExit()
    guard proc.terminationStatus == 0 else {
      let msg = String(data: errData, encoding: .utf8) ?? "exit \(proc.terminationStatus)"
      throw LiveOutpostIntegrationError.processStartFailed("openssl \(arguments.first ?? "") failed: \(msg)")
    }
  }
}

// MARK: - Observable Process Line Waiter (Zero Sleep)

private final class ProcessLineWatcher: @unchecked Sendable {
  private let lock = NSLock()
  private var accumulatedLines: [String] = []
  private var buffer = Data()
  private var finished = false
  private var waiters: [(predicate: @Sendable (String) -> Bool, continuation: CheckedContinuation<String, Error>)] = []

  func attach(to fileHandle: FileHandle) {
    let queue = DispatchQueue(label: "com.tumbleweedlabs.outpost.integration.pipe-reader")
    queue.async { [weak self] in
      while true {
        let chunk = fileHandle.availableData
        if chunk.isEmpty {
          self?.handleEOF()
          return
        }
        self?.ingest(chunk)
      }
    }
  }

  private func ingest(_ chunk: Data) {
    var newlyCompletedLines: [String] = []
    lock.lock()
    buffer.append(chunk)
    while let newlineIdx = buffer.firstIndex(of: 0x0A) {
      let lineData = buffer.prefix(upTo: newlineIdx)
      buffer.removeSubrange(buffer.startIndex...newlineIdx)
      if let line = String(data: lineData, encoding: .utf8) {
        let cleaned = line.trimmingCharacters(in: CharacterSet(charactersIn: "\r"))
        accumulatedLines.append(cleaned)
        newlyCompletedLines.append(cleaned)
      }
    }
    var resumed: [(CheckedContinuation<String, Error>, String)] = []
    for line in newlyCompletedLines {
      var remaining: [(predicate: @Sendable (String) -> Bool, continuation: CheckedContinuation<String, Error>)] = []
      for waiter in waiters {
        if waiter.predicate(line) {
          resumed.append((waiter.continuation, line))
        } else {
          remaining.append(waiter)
        }
      }
      waiters = remaining
    }
    lock.unlock()

    for (cont, line) in resumed {
      cont.resume(returning: line)
    }
  }

  private func handleEOF() {
    lock.lock()
    if !buffer.isEmpty, let tail = String(data: buffer, encoding: .utf8) {
      accumulatedLines.append(tail)
      buffer.removeAll()
    }
    finished = true
    let pending = waiters
    waiters.removeAll()
    let snapshot = accumulatedLines.joined(separator: "\n")
    lock.unlock()

    for waiter in pending {
      waiter.continuation.resume(
        throwing: LiveOutpostIntegrationError.processStartFailed("Process stream reached EOF before expected line. Output:\n\(snapshot)")
      )
    }
  }

  func allOutput() -> String {
    lock.withLock { accumulatedLines.joined(separator: "\n") }
  }

  func waitForLine(
    timeoutSeconds: TimeInterval = 30.0,
    matching predicate: @escaping @Sendable (String) -> Bool
  ) async throws -> String {
    try await withCheckedThrowingContinuation { continuation in
      let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "com.tumbleweedlabs.outpost.integration.line-timeout"))
      let gate = IntegrationOnceGate()

      lock.lock()
      if let existing = accumulatedLines.first(where: predicate) {
        lock.unlock()
        gate.runOnce { continuation.resume(returning: existing) }
        return
      }
      if finished {
        let snapshot = accumulatedLines.joined(separator: "\n")
        lock.unlock()
        gate.runOnce {
          continuation.resume(
            throwing: LiveOutpostIntegrationError.processStartFailed("Process stream already ended. Output:\n\(snapshot)")
          )
        }
        return
      }

      let wrappedPredicate: @Sendable (String) -> Bool = { line in
        predicate(line)
      }
      waiters.append((predicate: wrappedPredicate, continuation: continuation))
      let waiterIndex = waiters.count - 1
      lock.unlock()

      // Store timeout cancellation cleanly using a second-level check via gate.
      _ = waiterIndex
      timer.schedule(deadline: .now() + timeoutSeconds)
      timer.setEventHandler { [weak self] in
        timer.cancel()
        guard let self else { return }
        self.lock.lock()
        let snapshot = self.accumulatedLines.joined(separator: "\n")
        let pending = self.waiters
        self.waiters.removeAll()
        self.lock.unlock()
        gate.runOnce {
          for w in pending {
            w.continuation.resume(
              throwing: LiveOutpostIntegrationError.timeout("Timed out waiting for process output line. Captured output:\n\(snapshot)")
            )
          }
        }
      }
      timer.resume()
    }
  }
}

final class IntegrationOnceGate: @unchecked Sendable {
  private let lock = NSLock()
  private var fired = false

  @discardableResult
  func runOnce(_ body: () -> Void) -> Bool {
    let run = lock.withLock { () -> Bool in
      if fired { return false }
      fired = true
      return true
    }
    if run { body() }
    return run
  }
}

// MARK: - Live Fake-S3 Process

struct FakeS3Config: Sendable {
  let url: String
  let region: String
  let accessKey: String
  let secretKey: String
  let bucket: String
}

final class LiveFakeS3Process: @unchecked Sendable {
  let config: FakeS3Config
  private let process: Process
  private let stdoutWatcher: ProcessLineWatcher
  private let stderrWatcher: ProcessLineWatcher

  private init(process: Process, config: FakeS3Config, stdoutWatcher: ProcessLineWatcher, stderrWatcher: ProcessLineWatcher) {
    self.process = process
    self.config = config
    self.stdoutWatcher = stdoutWatcher
    self.stderrWatcher = stderrWatcher
  }

  static func start(binaryPath: String, bucket: String = "outpost-macos-test") async throws -> LiveFakeS3Process {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: binaryPath)
    process.arguments = ["-buckets", bucket]
    let stdoutPipe = Pipe()
    let stderrPipe = Pipe()
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = stdoutPipe
    process.standardError = stderrPipe

    let stdoutWatcher = ProcessLineWatcher()
    let stderrWatcher = ProcessLineWatcher()
    stdoutWatcher.attach(to: stdoutPipe.fileHandleForReading)
    stderrWatcher.attach(to: stderrPipe.fileHandleForReading)

    try process.run()

    let readyLine = try await stdoutWatcher.waitForLine(timeoutSeconds: 15.0) { line in
      line.contains("\"msg\":\"listening\"") || line.contains("\"msg\": \"listening\"")
    }
    guard let data = readyLine.data(using: .utf8),
          let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          let url = json["url"] as? String,
          let region = json["region"] as? String,
          let accessKey = json["access_key_id"] as? String,
          let secretKey = json["secret_access_key"] as? String else {
      process.terminate()
      throw LiveOutpostIntegrationError.processStartFailed("Unexpected outpost-fakes3 listening JSON: \(readyLine)")
    }

    let cfg = FakeS3Config(
      url: url,
      region: region,
      accessKey: accessKey,
      secretKey: secretKey,
      bucket: bucket
    )
    return LiveFakeS3Process(process: process, config: cfg, stdoutWatcher: stdoutWatcher, stderrWatcher: stderrWatcher)
  }

  func stop() {
    terminateProcessWithKillFallback(process, timeoutSeconds: 5.0)
  }

  deinit {
    stop()
  }
}

private func terminateProcessWithKillFallback(_ process: Process, timeoutSeconds: TimeInterval = 5.0) {
  guard process.isRunning else { return }
  let sem = DispatchSemaphore(value: 0)
  process.terminationHandler = { _ in sem.signal() }
  process.terminate()
  if sem.wait(timeout: .now() + timeoutSeconds) == .timedOut, process.isRunning {
    kill(process.processIdentifier, SIGKILL)
    _ = sem.wait(timeout: .now() + 2.0)
  }
}

// MARK: - Live Outpost HTTPS Server Harness

private final class NoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, URLSessionDelegate, @unchecked Sendable {
  private let trustDelegate: OutpostTLSTrustSessionDelegate

  init(trustConfiguration: OutpostTLSTrustConfiguration) {
    self.trustDelegate = OutpostTLSTrustSessionDelegate(trustConfiguration: trustConfiguration)
    super.init()
  }

  func urlSession(
    _ session: URLSession,
    didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    trustDelegate.urlSession(session, didReceive: challenge, completionHandler: completionHandler)
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}

final class LiveOutpostServer: @unchecked Sendable {
  let baseURL: String
  let dataDir: URL
  let pki: EphemeralTestPKI
  let fakeS3: LiveFakeS3Process?
  let browserSession: URLSession
  let loopbackSession: URLSession

  private let tempRoot: URL
  private let process: Process
  private let stdoutWatcher: ProcessLineWatcher
  private let stderrWatcher: ProcessLineWatcher

  private init(
    tempRoot: URL,
    dataDir: URL,
    baseURL: String,
    pki: EphemeralTestPKI,
    process: Process,
    fakeS3: LiveFakeS3Process?,
    stdoutWatcher: ProcessLineWatcher,
    stderrWatcher: ProcessLineWatcher
  ) throws {
    self.tempRoot = tempRoot
    self.dataDir = dataDir
    self.baseURL = baseURL
    self.pki = pki
    self.process = process
    self.fakeS3 = fakeS3
    self.stdoutWatcher = stdoutWatcher
    self.stderrWatcher = stderrWatcher

    let trustConfig = try OutpostTLSTrustConfiguration(pemData: pki.caPEMData)
    let cfg = URLSessionConfiguration.ephemeral
    cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
    cfg.urlCache = nil
    cfg.httpShouldSetCookies = false
    self.browserSession = URLSession(configuration: cfg, delegate: NoRedirectSessionDelegate(trustConfiguration: trustConfig), delegateQueue: nil)

    let loopCfg = URLSessionConfiguration.ephemeral
    loopCfg.requestCachePolicy = .reloadIgnoringLocalCacheData
    loopCfg.urlCache = nil
    loopCfg.connectionProxyDictionary = [:]
    self.loopbackSession = URLSession(configuration: loopCfg)
  }

  static func start(
    outpostBinaryPath: String,
    fakeS3BinaryPath: String? = nil
  ) async throws -> LiveOutpostServer {
    let tempRoot = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-live-srv-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)

    let pki = try EphemeralTestPKI.generate(in: tempRoot.appendingPathComponent("pki", isDirectory: true))
    var fakeS3Proc: LiveFakeS3Process?
    if let fakeS3BinaryPath {
      fakeS3Proc = try await LiveFakeS3Process.start(binaryPath: fakeS3BinaryPath)
    }

    var lastError: Error?
    for attempt in 1...3 {
      let dataDir = tempRoot.appendingPathComponent("data-\(attempt)", isDirectory: true)
      try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
      do {
        let port = try allocateLoopbackPort()
        let listenAddr = "127.0.0.1:\(port)"
        let publicURL = "https://\(listenAddr)"

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: outpostBinaryPath)
        proc.arguments = ["serve"]
        proc.currentDirectoryURL = dataDir

        var env = ProcessInfo.processInfo.environment.filter { !$0.key.hasPrefix("OUTPOST_") }
        env["OUTPOST_DATA_DIR"] = dataDir.path
        env["OUTPOST_LISTEN_ADDR"] = listenAddr
        env["OUTPOST_PUBLIC_URL"] = publicURL
        env["OUTPOST_LOG_FORMAT"] = "json"
        env["OUTPOST_TLS_CERT_FILE"] = pki.serverCertURL.path
        env["OUTPOST_TLS_KEY_FILE"] = pki.serverKeyURL.path
        env["OUTPOST_HTTPS_ENFORCEMENT"] = "enforce"
        if let s3 = fakeS3Proc?.config {
          env["OUTPOST_STORAGE_BACKEND"] = "s3"
          env["OUTPOST_STORAGE_S3_ENDPOINT"] = s3.url
          env["OUTPOST_STORAGE_S3_REGION"] = s3.region
          env["OUTPOST_STORAGE_S3_BUCKET"] = s3.bucket
          env["OUTPOST_STORAGE_S3_PATH_STYLE"] = "true"
          env["OUTPOST_STORAGE_S3_ACCESS_KEY_ID"] = s3.accessKey
          env["OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY"] = s3.secretKey
        }
        proc.environment = env

        let stdoutPipe = Pipe()
        let stderrPipe = Pipe()
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = stdoutPipe
        proc.standardError = stderrPipe

        let stdoutWatcher = ProcessLineWatcher()
        let stderrWatcher = ProcessLineWatcher()
        stdoutWatcher.attach(to: stdoutPipe.fileHandleForReading)
        stderrWatcher.attach(to: stderrPipe.fileHandleForReading)

        try proc.run()

        let readyLine: String
        do {
          readyLine = try await stdoutWatcher.waitForLine(timeoutSeconds: 30.0) { line in
            line.contains("\"msg\":\"listening with TLS\"") || line.contains("\"msg\": \"listening with TLS\"")
          }
        } catch {
          terminateProcessWithKillFallback(proc)
          throw error
        }
        guard let lineData = readyLine.data(using: .utf8),
              let json = try JSONSerialization.jsonObject(with: lineData) as? [String: Any],
              let addr = json["addr"] as? String else {
          terminateProcessWithKillFallback(proc)
          throw LiveOutpostIntegrationError.processStartFailed("Malformed listening JSON: \(readyLine)")
        }

        let server = try LiveOutpostServer(
          tempRoot: tempRoot,
          dataDir: dataDir,
          baseURL: "https://\(addr)",
          pki: pki,
          process: proc,
          fakeS3: fakeS3Proc,
          stdoutWatcher: stdoutWatcher,
          stderrWatcher: stderrWatcher
        )

        // Verify /readyz over custom CA TLS. On failure, terminate ONLY this attempt's
        // outpost process so retries keep `tempRoot`, PKI certs, and `fakeS3Proc` intact.
        do {
          let readyURL = URL(string: "\(server.baseURL)/readyz")!
          let (_, readyResp) = try await server.browserSession.data(from: readyURL)
          guard let http = readyResp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw LiveOutpostIntegrationError.processStartFailed("/readyz failed on attempt \(attempt)")
          }
        } catch {
          server.browserSession.invalidateAndCancel()
          server.loopbackSession.invalidateAndCancel()
          terminateProcessWithKillFallback(proc)
          throw error
        }
        return server
      } catch {
        lastError = error
      }
    }

    fakeS3Proc?.stop()
    try? FileManager.default.removeItem(at: tempRoot)
    throw lastError ?? LiveOutpostIntegrationError.processStartFailed("Failed to start live outpost")
  }

  func stop() {
    browserSession.invalidateAndCancel()
    loopbackSession.invalidateAndCancel()
    terminateProcessWithKillFallback(process, timeoutSeconds: 5.0)
    fakeS3?.stop()
    try? FileManager.default.removeItem(at: tempRoot)
  }

  deinit {
    if process.isRunning {
      process.terminate()
    }
    fakeS3?.stop()
  }

  private static func allocateLoopbackPort() throws -> UInt16 {
    let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else {
      throw LiveOutpostIntegrationError.processStartFailed("socket() failed: \(errno)")
    }
    defer { Darwin.close(fd) }

    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = 0
    addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

    let bindRes = withUnsafePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    guard bindRes == 0 else {
      throw LiveOutpostIntegrationError.processStartFailed("bind() failed: \(errno)")
    }

    var boundAddr = sockaddr_in()
    var len = socklen_t(MemoryLayout<sockaddr_in>.size)
    let nameRes = withUnsafeMutablePointer(to: &boundAddr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.getsockname(fd, $0, &len)
      }
    }
    guard nameRes == 0 else {
      throw LiveOutpostIntegrationError.processStartFailed("getsockname() failed: \(errno)")
    }
    return UInt16(bigEndian: boundAddr.sin_port)
  }

  // MARK: - Browser / Admin API Helpers

  struct AdminSession: Sendable {
    let userId: String
    let cookie: String
  }

  func setupAdminUser(
    email: String = "macos-drive@example.test",
    username: String = "macosdrive",
    password: String = "correct horse battery staple"
  ) async throws -> AdminSession {
    var req = URLRequest(url: URL(string: "\(baseURL)/api/v1/auth/setup")!)
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.setValue(baseURL, forHTTPHeaderField: "Origin")
    req.httpBody = try JSONSerialization.data(withJSONObject: [
      "email": email,
      "username": username,
      "password": password,
    ])
    let (data, resp) = try await browserSession.data(for: req)
    guard let http = resp as? HTTPURLResponse, http.statusCode == 201 else {
      let body = String(data: data, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("POST /api/v1/auth/setup failed: \((resp as? HTTPURLResponse)?.statusCode ?? -1) \(body)")
    }
    guard let cookie = extractSessionCookie(from: http) else {
      throw LiveOutpostIntegrationError.httpFailure("Missing session cookie in /api/v1/auth/setup response")
    }
    let json = (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    let userId = ((json["user"] as? [String: Any])?["id"] as? String)
      ?? (json["id"] as? String)
      ?? ""
    guard !userId.isEmpty else {
      throw LiveOutpostIntegrationError.httpFailure("Missing user id in /api/v1/auth/setup response")
    }
    return AdminSession(userId: userId, cookie: cookie)
  }

  /// Drives the real browser consent flow (`GET /api/v1/oauth/authorize` ->
  /// `POST /api/v1/oauth/consent/{approval}` -> `GET <loopback redirect_to>`).
  func approveOAuthAuthorizeURL(_ authorizeURL: URL, session: AdminSession) async throws {
    var authzReq = URLRequest(url: authorizeURL)
    authzReq.httpMethod = "GET"
    authzReq.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    let (authzData, authzResp) = try await browserSession.data(for: authzReq)
    guard let authzHTTP = authzResp as? HTTPURLResponse, authzHTTP.statusCode == 302,
          let location = authzHTTP.value(forHTTPHeaderField: "Location") else {
      let body = String(data: authzData, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("GET /api/v1/oauth/authorize failed: \((authzResp as? HTTPURLResponse)?.statusCode ?? -1) \(body)")
    }
    let consentURLString = location.hasPrefix("http") ? location : "\(baseURL)\(location)"
    guard let consentComponents = URLComponents(string: consentURLString),
          let approvalId = consentComponents.queryItems?.first(where: { $0.name == "approval" })?.value,
          !approvalId.isEmpty else {
      throw LiveOutpostIntegrationError.httpFailure("Missing approval query parameter in Location: \(location)")
    }

    var consentReq = URLRequest(url: URL(string: "\(baseURL)/api/v1/oauth/consent/\(approvalId)")!)
    consentReq.httpMethod = "POST"
    consentReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
    consentReq.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    consentReq.setValue(baseURL, forHTTPHeaderField: "Origin")
    consentReq.httpBody = try JSONSerialization.data(withJSONObject: ["decision": "allow"])
    let (consentData, consentResp) = try await browserSession.data(for: consentReq)
    guard let consentHTTP = consentResp as? HTTPURLResponse, consentHTTP.statusCode == 200,
          let consentJSON = try JSONSerialization.jsonObject(with: consentData) as? [String: Any],
          let redirectTo = consentJSON["redirect_to"] as? String,
          let redirectURL = URL(string: redirectTo) else {
      let body = String(data: consentData, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("POST /api/v1/oauth/consent failed: \((consentResp as? HTTPURLResponse)?.statusCode ?? -1) \(body)")
    }

    let (cbData, cbResp) = try await loopbackSession.data(from: redirectURL)
    guard let cbHTTP = cbResp as? HTTPURLResponse, cbHTTP.statusCode == 200 else {
      let body = String(data: cbData, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("GET loopback callback failed: \((cbResp as? HTTPURLResponse)?.statusCode ?? -1) \(body)")
    }
  }

  func listDevices(session: AdminSession) async throws -> [[String: Any]] {
    var req = URLRequest(url: URL(string: "\(baseURL)/api/v1/me/devices")!)
    req.httpMethod = "GET"
    req.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    let (data, resp) = try await browserSession.data(for: req)
    guard let http = resp as? HTTPURLResponse, http.statusCode == 200,
          let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          let items = json["items"] as? [[String: Any]] else {
      let body = String(data: data, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("GET /api/v1/me/devices failed: \((resp as? HTTPURLResponse)?.statusCode ?? -1) \(body)")
    }
    return items
  }

  func signOutOtherDevices(session: AdminSession) async throws {
    var req = URLRequest(url: URL(string: "\(baseURL)/api/v1/me/devices/sign-out-others")!)
    req.httpMethod = "POST"
    req.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    req.setValue(baseURL, forHTTPHeaderField: "Origin")
    let (data, resp) = try await browserSession.data(for: req)
    guard let http = resp as? HTTPURLResponse, http.statusCode == 204 else {
      let body = String(data: data, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("POST /api/v1/me/devices/sign-out-others failed: \((resp as? HTTPURLResponse)?.statusCode ?? -1) \(body)")
    }
  }

  func revokeDevice(id: String, session: AdminSession) async throws {
    var req = URLRequest(url: URL(string: "\(baseURL)/api/v1/me/devices/\(id)")!)
    req.httpMethod = "DELETE"
    req.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    req.setValue(baseURL, forHTTPHeaderField: "Origin")
    let (data, resp) = try await browserSession.data(for: req)
    guard let http = resp as? HTTPURLResponse, http.statusCode == 204 else {
      let body = String(data: data, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("DELETE /api/v1/me/devices/\(id) failed: \((resp as? HTTPURLResponse)?.statusCode ?? -1) \(body)")
    }
  }

  func wipeLockedDevice(id: String, session: AdminSession) async throws {
    var req = URLRequest(url: URL(string: "\(baseURL)/api/v1/me/devices/\(id)/wipe")!)
    req.httpMethod = "POST"
    req.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    req.setValue(baseURL, forHTTPHeaderField: "Origin")
    let (data, resp) = try await browserSession.data(for: req)
    guard let http = resp as? HTTPURLResponse, http.statusCode == 204 else {
      let body = String(data: data, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("POST /api/v1/me/devices/\(id)/wipe failed: \((resp as? HTTPURLResponse)?.statusCode ?? -1) \(body)")
    }
  }

  func webCreateFolder(name: String, parentId: String? = nil, session: AdminSession) async throws -> [String: Any] {
    var req = URLRequest(url: URL(string: "\(baseURL)/api/v1/drive/items/folders")!)
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    req.setValue(baseURL, forHTTPHeaderField: "Origin")
    var body: [String: Any] = ["name": name]
    if let parentId { body["parent_id"] = parentId }
    req.httpBody = try JSONSerialization.data(withJSONObject: body)
    let (data, resp) = try await browserSession.data(for: req)
    guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode),
          let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      let txt = String(data: data, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("POST /api/v1/drive/items/folders failed: \((resp as? HTTPURLResponse)?.statusCode ?? -1) \(txt)")
    }
    return json
  }

  func webReplaceFile(
    itemId: String,
    name: String,
    parentId: String? = nil,
    contents: Data,
    session: AdminSession
  ) async throws -> [String: Any] {
    let existing = try await webGetItem(itemId: itemId, session: session)
    let etag = existing?["write_etag"] as? String
    return try await webUploadFile(
      name: name,
      parentId: parentId,
      contents: contents,
      collision: "replace",
      ifMatch: etag,
      session: session
    )
  }

  func webUploadFile(
    name: String,
    parentId: String? = nil,
    contents: Data,
    collision: String? = nil,
    ifMatch: String? = nil,
    session: AdminSession
  ) async throws -> [String: Any] {
    var components = URLComponents(string: "\(baseURL)/api/v1/drive/items/upload")!
    var queryItems: [URLQueryItem] = [URLQueryItem(name: "name", value: name)]
    if let parentId { queryItems.append(URLQueryItem(name: "parent_id", value: parentId)) }
    if let collision { queryItems.append(URLQueryItem(name: "collision", value: collision)) }
    components.queryItems = queryItems

    var req = URLRequest(url: components.url!)
    req.httpMethod = "POST"
    req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
    req.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    req.setValue(baseURL, forHTTPHeaderField: "Origin")
    if let ifMatch { req.setValue(ifMatch, forHTTPHeaderField: "If-Match") }
    req.httpBody = contents
    let (data, resp) = try await browserSession.data(for: req)
    guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode),
          let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      let txt = String(data: data, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("POST /api/v1/drive/items/upload failed: \((resp as? HTTPURLResponse)?.statusCode ?? -1) \(txt)")
    }
    return json
  }

  func webGetItem(itemId: String, session: AdminSession) async throws -> [String: Any]? {
    var req = URLRequest(url: URL(string: "\(baseURL)/api/v1/drive/items/\(itemId)")!)
    req.httpMethod = "GET"
    req.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    let (data, resp) = try await browserSession.data(for: req)
    guard let http = resp as? HTTPURLResponse else { return nil }
    if http.statusCode == 404 { return nil }
    guard http.statusCode == 200,
          let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      let txt = String(data: data, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("GET /api/v1/drive/items/\(itemId) failed: \(http.statusCode) \(txt)")
    }
    return json
  }

  func webListItems(parentId: String? = nil, session: AdminSession) async throws -> [[String: Any]] {
    var components = URLComponents(string: "\(baseURL)/api/v1/drive/items")!
    if let parentId {
      components.queryItems = [URLQueryItem(name: "parent_id", value: parentId)]
    }
    var req = URLRequest(url: components.url!)
    req.httpMethod = "GET"
    req.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    let (data, resp) = try await browserSession.data(for: req)
    guard let http = resp as? HTTPURLResponse, http.statusCode == 200,
          let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          let items = json["items"] as? [[String: Any]] else {
      let txt = String(data: data, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("GET /api/v1/drive/items failed: \((resp as? HTTPURLResponse)?.statusCode ?? -1) \(txt)")
    }
    return items
  }

  func webDownloadItem(itemId: String, session: AdminSession) async throws -> (data: Data, response: HTTPURLResponse) {
    var req = URLRequest(url: URL(string: "\(baseURL)/api/v1/drive/items/\(itemId)/download")!)
    req.httpMethod = "GET"
    req.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    let (data, resp) = try await browserSession.data(for: req)
    guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
      let txt = String(data: data, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("GET /api/v1/drive/items/\(itemId)/download failed: \((resp as? HTTPURLResponse)?.statusCode ?? -1) \(txt)")
    }
    return (data, http)
  }

  func webRenameItem(itemId: String, newName: String, session: AdminSession) async throws -> [String: Any] {
    var req = URLRequest(url: URL(string: "\(baseURL)/api/v1/drive/items/\(itemId)/rename")!)
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    req.setValue(baseURL, forHTTPHeaderField: "Origin")
    req.httpBody = try JSONSerialization.data(withJSONObject: ["name": newName])
    let (data, resp) = try await browserSession.data(for: req)
    guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode),
          let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      let txt = String(data: data, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("POST rename failed: \((resp as? HTTPURLResponse)?.statusCode ?? -1) \(txt)")
    }
    return json
  }

  func webTrashItem(itemId: String, session: AdminSession) async throws {
    var req = URLRequest(url: URL(string: "\(baseURL)/api/v1/drive/trash")!)
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    req.setValue(baseURL, forHTTPHeaderField: "Origin")
    req.httpBody = try JSONSerialization.data(withJSONObject: ["item_ids": [itemId]])
    let (data, resp) = try await browserSession.data(for: req)
    guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
      let txt = String(data: data, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("POST /api/v1/drive/trash failed: \((resp as? HTTPURLResponse)?.statusCode ?? -1) \(txt)")
    }
  }

  func webListTrash(session: AdminSession) async throws -> [[String: Any]] {
    var req = URLRequest(url: URL(string: "\(baseURL)/api/v1/drive/trash")!)
    req.httpMethod = "GET"
    req.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    let (data, resp) = try await browserSession.data(for: req)
    guard let http = resp as? HTTPURLResponse, http.statusCode == 200,
          let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          let items = json["items"] as? [[String: Any]] else {
      let txt = String(data: data, encoding: .utf8) ?? ""
      throw LiveOutpostIntegrationError.httpFailure("GET /api/v1/drive/trash failed: \((resp as? HTTPURLResponse)?.statusCode ?? -1) \(txt)")
    }
    return items
  }

  /// Advances `workspace_sync_state.pruned_before_seq` in `outpost.db` to the current
  /// `MAX(seq)` in `workspace_changes`, so the live `outpost` server deterministically
  /// returns HTTP `410 sync_cursor_expired` for any older cursor.
  func advancePrunedBeforeSeqToLatest() throws -> Int64 {
    let dbURL = dataDir.appendingPathComponent("outpost.db")
    var db: OpaquePointer?
    guard sqlite3_open_v2(dbURL.path, &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK, let db else {
      let msg = db.map { String(cString: sqlite3_errmsg($0)) } ?? "unknown error"
      if let db { sqlite3_close(db) }
      throw LiveOutpostIntegrationError.sqliteFailure("sqlite3_open_v2 failed: \(msg)")
    }
    defer { sqlite3_close(db) }
    sqlite3_busy_timeout(db, 5_000)

    var maxSeq: Int64 = 0
    var workspaceId: String = ""

    var stmt: OpaquePointer?
    let selectSQL = "SELECT workspace_id, MAX(seq) FROM workspace_changes GROUP BY workspace_id;"
    guard sqlite3_prepare_v2(db, selectSQL, -1, &stmt, nil) == SQLITE_OK else {
      throw LiveOutpostIntegrationError.sqliteFailure("prepare select failed: \(String(cString: sqlite3_errmsg(db)))")
    }
    var workspaceRows: [(String, Int64)] = []
    while sqlite3_step(stmt) == SQLITE_ROW {
      if let wsPtr = sqlite3_column_text(stmt, 0) {
        workspaceRows.append((String(cString: wsPtr), sqlite3_column_int64(stmt, 1)))
      }
    }
    sqlite3_finalize(stmt)
    guard workspaceRows.count == 1 else {
      throw LiveOutpostIntegrationError.sqliteFailure("Expected exactly 1 workspace in workspace_changes, found \(workspaceRows.count)")
    }
    workspaceId = workspaceRows[0].0
    maxSeq = workspaceRows[0].1

    var upsertStmt: OpaquePointer?
    let upsertSQL = """
      INSERT INTO workspace_sync_state (workspace_id, pruned_before_seq) VALUES (?1, ?2)
      ON CONFLICT(workspace_id) DO UPDATE SET pruned_before_seq = MAX(pruned_before_seq, excluded.pruned_before_seq);
      """
    guard sqlite3_prepare_v2(db, upsertSQL, -1, &upsertStmt, nil) == SQLITE_OK else {
      throw LiveOutpostIntegrationError.sqliteFailure("prepare upsert failed: \(String(cString: sqlite3_errmsg(db)))")
    }
    defer { sqlite3_finalize(upsertStmt) }
    let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    sqlite3_bind_text(upsertStmt, 1, workspaceId, -1, SQLITE_TRANSIENT)
    sqlite3_bind_int64(upsertStmt, 2, maxSeq)
    guard sqlite3_step(upsertStmt) == SQLITE_DONE else {
      throw LiveOutpostIntegrationError.sqliteFailure("step upsert failed: \(String(cString: sqlite3_errmsg(db)))")
    }
    return maxSeq
  }

  private func extractSessionCookie(from response: HTTPURLResponse) -> String? {
    for (k, v) in response.allHeaderFields {
      guard String(describing: k).lowercased() == "set-cookie" else { continue }
      let raw = String(describing: v)
      // HTTPURLResponse may coalesce multiple Set-Cookie values with ", ".
      for token in raw.components(separatedBy: ",") {
        let firstPart = token.trimmingCharacters(in: .whitespacesAndNewlines)
          .components(separatedBy: ";")
          .first ?? ""
        if firstPart.hasPrefix("__Host-outpost_session=") || firstPart.hasPrefix("outpost_session=") {
          return firstPart
        }
      }
    }
    return nil
  }
}

// MARK: - Live macOS Client Stack (Real URLSession + Custom CA + Tus + Adapter + CLI)

final class IntegrationSSEEventCollector: @unchecked Sendable {
  private let lock = NSLock()
  private var events: [DriveSSEEvent] = []
  private var waiters: [(predicate: @Sendable (DriveSSEEvent) -> Bool, gate: IntegrationOnceGate, timer: DispatchSourceTimer, cont: CheckedContinuation<DriveSSEEvent?, Never>)] = []

  func record(_ event: DriveSSEEvent) {
    var ready: [(IntegrationOnceGate, DispatchSourceTimer, CheckedContinuation<DriveSSEEvent?, Never>, DriveSSEEvent)] = []
    lock.lock()
    events.append(event)
    var remaining: [(predicate: @Sendable (DriveSSEEvent) -> Bool, gate: IntegrationOnceGate, timer: DispatchSourceTimer, cont: CheckedContinuation<DriveSSEEvent?, Never>)] = []
    for w in waiters {
      if w.predicate(event) {
        ready.append((w.gate, w.timer, w.cont, event))
      } else {
        remaining.append(w)
      }
    }
    waiters = remaining
    lock.unlock()

    for (gate, timer, cont, ev) in ready {
      timer.cancel()
      gate.runOnce { cont.resume(returning: ev) }
    }
  }

  func waitForEvent(
    timeoutSeconds: TimeInterval = 15.0,
    matching predicate: @escaping @Sendable (DriveSSEEvent) -> Bool
  ) async throws -> DriveSSEEvent {
    let matched: DriveSSEEvent? = await withCheckedContinuation { continuation in
      let gate = IntegrationOnceGate()
      let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "com.tumbleweedlabs.outpost.integration.sse-wait"))
      lock.lock()
      if let existing = events.first(where: predicate) {
        lock.unlock()
        gate.runOnce { continuation.resume(returning: existing) }
        return
      }
      waiters.append((predicate: predicate, gate: gate, timer: timer, cont: continuation))
      lock.unlock()

      timer.schedule(deadline: .now() + timeoutSeconds)
      timer.setEventHandler { [weak self] in
        timer.cancel()
        self?.lock.lock()
        self?.waiters.removeAll { $0.gate === gate }
        self?.lock.unlock()
        gate.runOnce { continuation.resume(returning: nil) }
      }
      timer.resume()
    }
    guard let matched else {
      throw LiveOutpostIntegrationError.timeout("Timed out waiting for matching live SSE event")
    }
    return matched
  }
}

final class IntegrationSignalCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  private var waiters: [(threshold: Int, gate: IntegrationOnceGate, timer: DispatchSourceTimer, cont: CheckedContinuation<Int?, Never>)] = []

  func increment() {
    var ready: [(IntegrationOnceGate, DispatchSourceTimer, CheckedContinuation<Int?, Never>, Int)] = []
    lock.lock()
    count += 1
    let current = count
    var remaining: [(threshold: Int, gate: IntegrationOnceGate, timer: DispatchSourceTimer, cont: CheckedContinuation<Int?, Never>)] = []
    for w in waiters {
      if current > w.threshold {
        ready.append((w.gate, w.timer, w.cont, current))
      } else {
        remaining.append(w)
      }
    }
    waiters = remaining
    lock.unlock()

    for (gate, timer, cont, val) in ready {
      timer.cancel()
      gate.runOnce { cont.resume(returning: val) }
    }
  }

  func value() -> Int {
    lock.withLock { count }
  }

  func wait(above threshold: Int, timeoutSeconds: TimeInterval = 15.0) async throws -> Int {
    let result: Int? = await withCheckedContinuation { continuation in
      let gate = IntegrationOnceGate()
      let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "com.tumbleweedlabs.outpost.integration.signal-counter"))
      lock.lock()
      if count > threshold {
        let current = count
        lock.unlock()
        gate.runOnce { continuation.resume(returning: current) }
        return
      }
      waiters.append((threshold: threshold, gate: gate, timer: timer, cont: continuation))
      lock.unlock()

      timer.schedule(deadline: .now() + timeoutSeconds)
      timer.setEventHandler { [weak self] in
        timer.cancel()
        self?.lock.lock()
        self?.waiters.removeAll { $0.gate === gate }
        self?.lock.unlock()
        gate.runOnce { continuation.resume(returning: nil) }
      }
      timer.resume()
    }
    guard let result else {
      throw LiveOutpostIntegrationError.timeout("Timed out waiting for signal count > \(threshold) (current=\(value()))")
    }
    return result
  }
}

final class IntegrationRecordingDomainClient: FileProviderDomainManagerClient, @unchecked Sendable {
  private let lock = NSLock()
  private var registeredDomain: DriveDomainSummary?
  private var removedModes: [DriveDomainRemovalMode] = []
  private var disconnectedReasons: [String] = []
  let workingSetSignals = IntegrationSignalCounter()
  let mountpointURL: URL
  var preservedDirtyURLToReturn: URL?

  init(mountpointURL: URL) {
    self.mountpointURL = mountpointURL
  }

  func domains() async throws -> [DriveDomainSummary] {
    lock.withLock { registeredDomain.map { [$0] } ?? [] }
  }

  func addDomain(_ domain: NSFileProviderDomain) async throws {
    XCTAssertFalse(domain.supportsSyncingTrash)
    lock.withLock {
      registeredDomain = DriveDomainSummary(
        identifier: domain.identifier.rawValue,
        displayName: domain.displayName,
        supportsSyncingTrash: domain.supportsSyncingTrash,
        userEnabled: true,
        isDisconnected: false,
        isHidden: false
      )
    }
  }

  func disconnect(
    domain: NSFileProviderDomain,
    reason: String,
    options: NSFileProviderManager.DisconnectionOptions
  ) async throws {
    XCTAssertFalse(domain.supportsSyncingTrash)
    lock.withLock {
      disconnectedReasons.append(reason)
      if let d = registeredDomain {
        registeredDomain = DriveDomainSummary(
          identifier: d.identifier,
          displayName: d.displayName,
          supportsSyncingTrash: false,
          userEnabled: d.userEnabled,
          isDisconnected: true,
          isHidden: d.isHidden
        )
      }
    }
  }

  func reconnect(domain: NSFileProviderDomain) async throws {
    XCTAssertFalse(domain.supportsSyncingTrash)
    lock.withLock {
      if let d = registeredDomain {
        registeredDomain = DriveDomainSummary(
          identifier: d.identifier,
          displayName: d.displayName,
          supportsSyncingTrash: false,
          userEnabled: d.userEnabled,
          isDisconnected: false,
          isHidden: d.isHidden
        )
      }
    }
  }

  func remove(domain: NSFileProviderDomain, mode: DriveDomainRemovalMode) async throws -> URL? {
    XCTAssertFalse(domain.supportsSyncingTrash)
    return lock.withLock {
      removedModes.append(mode)
      registeredDomain = nil
      return mode == .preserveDirtyUserData ? preservedDirtyURLToReturn : nil
    }
  }

  func waitForStabilization(domain: NSFileProviderDomain) async throws {}
  func userVisibleURL(for itemIdentifier: NSFileProviderItemIdentifier, domain: NSFileProviderDomain) async throws -> URL {
    mountpointURL
  }
  func signalEnumerator(for containerItemIdentifier: NSFileProviderItemIdentifier, domain: NSFileProviderDomain) async throws {
    if containerItemIdentifier == .workingSet {
      workingSetSignals.increment()
    }
  }
  func signalErrorResolved(_ error: Error, domain: NSFileProviderDomain) async throws {}
  func pendingItemsHintCount(domain: NSFileProviderDomain) async throws -> Int { 0 }

  func snapshotRemovedModes() -> [DriveDomainRemovalMode] { lock.withLock { removedModes } }
  func snapshotDisconnectedReasons() -> [String] { lock.withLock { disconnectedReasons } }
}

final class IntegrationMaterializedClient: FileProviderMaterializedAndEvictionClient, @unchecked Sendable {
  private let lock = NSLock()
  var materializedItems: [MaterializedItemSummary] = []
  var pendingResult = PendingItemsEnumerationResult(items: [])

  func enumerateMaterializedItems(domain: NSFileProviderDomain) async throws -> [MaterializedItemSummary] {
    lock.withLock { materializedItems }
  }

  func enumeratePendingItems(domain: NSFileProviderDomain) async throws -> PendingItemsEnumerationResult {
    lock.withLock { pendingResult }
  }

  func evictItem(identifier: NSFileProviderItemIdentifier, domain: NSFileProviderDomain) async throws {}

  func globalProgress(for kind: Progress.FileOperationKind, domain: NSFileProviderDomain) throws -> Progress? {
    nil
  }
}

final class IntegrationCLIStandardIO: CLIStandardIO, @unchecked Sendable {
  private let lock = NSLock()
  var stdout = ""
  var stderr = ""
  var isStdinTTY: Bool { false }

  func writeStdout(_ text: String) { lock.withLock { stdout += text } }
  func writeStderr(_ text: String) { lock.withLock { stderr += text } }
  func readLine() -> String? { nil }
  func readSecret(prompt: String, forceStdin: Bool) throws -> String { "" }

  func reset() {
    lock.withLock {
      stdout = ""
      stderr = ""
    }
  }

  func decodeStdoutJSON<T: Decodable>(_ type: T.Type) throws -> T {
    let text = lock.withLock { stdout }
    return try JSONDecoder().decode(type, from: Data(text.utf8))
  }
}

final class IntegrationPasteboard: DrivePasteboardWriting, @unchecked Sendable {
  private let lock = NSLock()
  private(set) var copied: [String] = []
  func copyString(_ value: String) -> Bool {
    lock.withLock { copied.append(value) }
    return true
  }
  func lastCopied() -> String? { lock.withLock { copied.last } }
}

struct IntegrationNoOpFileOpener: CLIFileOpening {
  func openLocalFile(at url: URL) throws {}
}

final class IntegrationInMemoryCredentialStorage: CredentialStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var stored: AuthCredentialRecord?

  func read() -> CredentialReadResult {
    lock.withLock {
      if let stored {
        return .ok(stored)
      }
      return .empty
    }
  }

  func currentRecord() -> AuthCredentialRecord? {
    lock.withLock { stored }
  }

  func save(_ record: AuthCredentialRecord) throws {
    lock.withLock { stored = record }
  }

  func clear() throws {
    lock.withLock { stored = nil }
  }
}

/// Complete real macOS client stack wired against a live `LiveOutpostServer` over
/// custom-CA TLS (`OutpostURLSessionFactory` + `URLSessionFileProviderHttpClient` +
/// `StreamingTusFileProviderUploader` + `OutpostDriveReplicatedExtensionAdapter` +
/// `DriveOAuthService` + `DriveSSEClient` + `DriveConflictResolutionService` +
/// `DriveShareLinkService` + `DriveRevocationCoordinator` + `OutpostDriveCLIServices`).
struct RecordedHTTPExchange: Sendable {
  let method: String
  let path: String
  let requestHeaders: [String: String]
  let statusCode: Int
  let responseHeaders: [String: String]
  let responseBody: Data
}

/// Transparent recording wrapper around real `URLSessionFileProviderHttpClient` so live
/// integration tests can assert exact wire-level status codes (`206`, `200`, `202` + `job_id`,
/// `410`) and request headers (`Range`, `If-Range`) without mocking the server.
final class RecordingFileProviderHttpClient: FileProviderHttpClient, @unchecked Sendable {
  private let inner: URLSessionFileProviderHttpClient
  private let lock = NSLock()
  private var exchanges: [RecordedHTTPExchange] = []
  private var downloads: [RecordedHTTPExchange] = []

  init(inner: URLSessionFileProviderHttpClient) {
    self.inner = inner
  }

  func send(_ request: FileProviderHttpRequest) throws -> FileProviderHttpResponse {
    let resp = try inner.send(request)
    lock.withLock {
      exchanges.append(
        RecordedHTTPExchange(
          method: request.method,
          path: request.url.path,
          requestHeaders: request.headers,
          statusCode: resp.statusCode,
          responseHeaders: resp.headers,
          responseBody: resp.body
        )
      )
    }
    return resp
  }

  func downloadToFile(_ request: FileProviderHttpRequest, destinationURL: URL) throws -> FileProviderDownloadResponse {
    try downloadToFile(request, destinationURL: destinationURL, progress: nil)
  }

  func downloadToFile(
    _ request: FileProviderHttpRequest,
    destinationURL: URL,
    progress: Progress?
  ) throws -> FileProviderDownloadResponse {
    let resp = try inner.downloadToFile(request, destinationURL: destinationURL, progress: progress)
    lock.withLock {
      downloads.append(
        RecordedHTTPExchange(
          method: request.method,
          path: request.url.path,
          requestHeaders: request.headers,
          statusCode: resp.statusCode,
          responseHeaders: resp.headers,
          responseBody: resp.errorBody
        )
      )
    }
    return resp
  }

  func uploadFile(_ request: FileProviderHttpRequest, fileURL: URL) throws -> FileProviderHttpResponse {
    try uploadFile(request, fileURL: fileURL, progress: nil)
  }

  func uploadFile(
    _ request: FileProviderHttpRequest,
    fileURL: URL,
    progress: Progress?
  ) throws -> FileProviderHttpResponse {
    let resp = try inner.uploadFile(request, fileURL: fileURL, progress: progress)
    lock.withLock {
      exchanges.append(
        RecordedHTTPExchange(
          method: request.method,
          path: request.url.path,
          requestHeaders: request.headers,
          statusCode: resp.statusCode,
          responseHeaders: resp.headers,
          responseBody: resp.body
        )
      )
    }
    return resp
  }

  func snapshotExchanges() -> [RecordedHTTPExchange] { lock.withLock { exchanges } }
  func snapshotDownloads() -> [RecordedHTTPExchange] { lock.withLock { downloads } }
}

final class RecordingTusUploader: FileProviderBackgroundUploader, @unchecked Sendable {
  private let inner: StreamingTusFileProviderUploader
  private let lock = NSLock()
  private var requests: [FileProviderTusUploadRequest] = []

  init(inner: StreamingTusFileProviderUploader) {
    self.inner = inner
  }

  func uploadViaTus(_ request: FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome {
    try uploadViaTus(request, progress: nil)
  }

  func uploadViaTus(
    _ request: FileProviderTusUploadRequest,
    progress: Progress?
  ) throws -> FileProviderTusUploadOutcome {
    lock.withLock { requests.append(request) }
    return try inner.uploadViaTus(request, progress: progress)
  }

  func snapshotRequests() -> [FileProviderTusUploadRequest] { lock.withLock { requests } }
}

final class RecordingCompanionWaker: OutpostDriveCompanionWaking, @unchecked Sendable {
  private let lock = NSLock()
  private var urls: [URL] = []

  func wakeCompanionApp(url: URL) async -> Result<Void, Error> {
    lock.withLock { urls.append(url) }
    return .success(())
  }

  func snapshotURLs() -> [URL] { lock.withLock { urls } }
}

final class LiveMacDriveClientStack: @unchecked Sendable {
  let rootDir: URL
  let tempDir: URL
  let mountpointURL: URL
  let config: OutpostDriveMacConfig
  let layout: OutpostDriveAppGroupLayout
  let customCAStore: OutpostDriveCustomCAStore
  let sessionFactory: OutpostURLSessionFactoring
  let credentialStorage: IntegrationInMemoryCredentialStorage
  let authStore: OutpostAuthStoreCore
  let controlStateStore: ControlStateStore
  let statusSnapshotStore: StatusSnapshotStore
  let marksStore: AvailableOfflineMarksStore
  let trashHoldStore: TrashHoldStore
  let conflictIntentStore: ConflictResolutionIntentStore
  let shareLinkHandoffStore: ShareLinkHandoffStore
  let openUIRequestStore: OpenUIRequestStore
  let fileProviderStateStore: FileProviderStateStore
  let conflictHandoffStore: FileProviderConflictHandoffStore
  let domainClient: IntegrationRecordingDomainClient
  let domainController: DriveDomainLifecycleController
  let materializedClient: IntegrationMaterializedClient
  let rawHTTPClient: URLSessionFileProviderHttpClient
  let httpClient: RecordingFileProviderHttpClient
  let rawTusUploader: StreamingTusFileProviderUploader
  let tusUploader: RecordingTusUploader
  let companionWaker: RecordingCompanionWaker
  let fileProviderService: FileProviderService
  let adapter: OutpostDriveReplicatedExtensionAdapter
  let apiClient: DriveAuthenticatedHTTPClient
  let oauthService: DriveOAuthService
  let conflictService: DriveConflictResolutionService
  let shareLinkService: DriveShareLinkService
  let revocationCoordinator: DriveRevocationCoordinator
  let signOutCoordinator: DriveSignOutCoordinator
  let cliIO: IntegrationCLIStandardIO
  let cliPasteboard: IntegrationPasteboard
  let cliServices: OutpostDriveCLIServices
  let userDefaultsSuiteName: String

  init(caCertURL: URL?, appVersion: String = "0.1.0-integration", deviceName: String = "MacBook-Integration-CI") throws {
    let id = UUID().uuidString.lowercased()
    self.rootDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-mac-stack-\(id)", isDirectory: true)
    let containerURL = rootDir.appendingPathComponent("group", isDirectory: true)
    self.tempDir = rootDir.appendingPathComponent("fp-temp", isDirectory: true)
    self.mountpointURL = rootDir.appendingPathComponent("Outpost Drive", isDirectory: true)
    let homeURL = rootDir.appendingPathComponent("home", isDirectory: true)
    try FileManager.default.createDirectory(at: containerURL, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: mountpointURL, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: homeURL, withIntermediateDirectories: true)

    self.config = OutpostDriveMacConfig(appBundleID: "com.tumbleweedlabs.outpost.drive.integration")
    self.layout = OutpostDriveAppGroupLayout(containerURL: containerURL)
    self.customCAStore = OutpostDriveCustomCAStore(layout: layout)
    if let caCertURL {
      _ = try customCAStore.importPEMFile(at: caCertURL)
    }
    self.sessionFactory = try customCAStore.makeSessionFactory()

    self.credentialStorage = IntegrationInMemoryCredentialStorage()
    let authDir = layout.authStoreDirectoryURL
    self.authStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: authDir),
      credentialStorage: credentialStorage,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: authDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: rootDir.appendingPathComponent("install", isDirectory: true)),
      sharedMetadataStorage: FileSharedMetadataStorage(
        directoryURL: containerURL.appendingPathComponent(FileSharedMetadataStorage.directoryName, isDirectory: true),
        shareHandoffDirectoryURL: containerURL.appendingPathComponent(FileSharedMetadataStorage.shareHandoffDirectoryName, isDirectory: true)
      ),
      pendingRevocationStorage: FilePendingRevocationMarkerStorage(directoryURL: authDir),
      sessionFactory: sessionFactory,
      appGroupDirectoryURL: authDir
    )

    self.controlStateStore = ControlStateStore(layout: layout)
    self.statusSnapshotStore = StatusSnapshotStore(layout: layout)
    self.marksStore = AvailableOfflineMarksStore(layout: layout)
    self.trashHoldStore = TrashHoldStore(layout: layout)
    self.conflictIntentStore = ConflictResolutionIntentStore(layout: layout)
    self.shareLinkHandoffStore = ShareLinkHandoffStore(layout: layout)
    self.openUIRequestStore = OpenUIRequestStore(layout: layout)
    self.fileProviderStateStore = FileProviderStateStore(rootDirectoryURL: layout.fileProviderStateDirectoryURL)
    self.conflictHandoffStore = FileProviderConflictHandoffStore(rootDirectoryURL: layout.fileProviderConflictsDirectoryURL)

    self.domainClient = IntegrationRecordingDomainClient(mountpointURL: mountpointURL)
    self.domainController = DriveDomainLifecycleController(config: config, client: domainClient)
    self.materializedClient = IntegrationMaterializedClient()

    self.rawHTTPClient = URLSessionFileProviderHttpClient(
      mode: .drive,
      sessionFactory: sessionFactory
    )
    self.httpClient = RecordingFileProviderHttpClient(inner: rawHTTPClient)
    let tokenProvider = AuthStoreStreamingTusTokenProvider(authStore: authStore)
    self.rawTusUploader = StreamingTusFileProviderUploader(
      tokenProvider: tokenProvider,
      protocolHeaderName: OutpostClientProfile.drive.protocolHeaderName,
      sessionFactory: sessionFactory
    )
    self.tusUploader = RecordingTusUploader(inner: rawTusUploader)
    self.companionWaker = RecordingCompanionWaker()

    let fpTrashHold = FileProviderTrashHoldStore(rootDirectoryURL: layout.rootDirectoryURL)
    let wsSignals = domainClient.workingSetSignals
    self.fileProviderService = FileProviderService(
      authStore: authStore,
      httpClient: httpClient,
      stateStore: fileProviderStateStore,
      conflictHandoffStore: conflictHandoffStore,
      trashHoldCoordinator: fpTrashHold,
      backgroundUploader: tusUploader,
      profile: .drive,
      onParentRefreshNeeded: { _ in wsSignals.increment() }
    )

    self.userDefaultsSuiteName = "com.tumbleweedlabs.outpost.integration.\(id)"
    let defaults = UserDefaults(suiteName: userDefaultsSuiteName) ?? .standard
    let domain = DriveFileProviderDomainFactory.makeDomain(config: config)
    let fpTemp = tempDir
    self.revocationCoordinator = DriveRevocationCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController,
      controlStateStore: controlStateStore,
      statusSnapshotStore: statusSnapshotStore,
      availableOfflineMarksStore: marksStore,
      trashHoldStore: trashHoldStore,
      conflictResolutionIntentStore: conflictIntentStore,
      shareLinkHandoffStore: shareLinkHandoffStore,
      openUIRequestStore: openUIRequestStore,
      conflictHandoffStore: conflictHandoffStore,
      fileProviderStateStore: fileProviderStateStore
    )

    self.apiClient = DriveAuthenticatedHTTPClient(
      authStore: authStore,
      customCAStore: customCAStore,
      controlStateStore: controlStateStore,
      httpClientOverride: httpClient,
      sessionFactoryOverride: sessionFactory
    )
    self.shareLinkService = DriveShareLinkService(
      httpClient: apiClient,
      fileProviderStateStore: fileProviderStateStore,
      domainController: domainController
    )
    self.conflictService = DriveConflictResolutionService(
      httpClient: apiClient,
      conflictHandoffStore: conflictHandoffStore,
      conflictResolutionIntentStore: conflictIntentStore,
      trashHoldStore: trashHoldStore,
      domainController: domainController,
      defaultLocalDeviceNameProvider: { deviceName }
    )
    self.oauthService = DriveOAuthService(
      authStore: authStore,
      customCAStore: customCAStore,
      controlStateStore: controlStateStore,
      urlOpener: NoOpDriveURLOpener(),
      sessionFactoryOverride: sessionFactory
    )
    self.signOutCoordinator = DriveSignOutCoordinator(
      layout: layout,
      authStore: authStore,
      customCAStore: customCAStore,
      domainController: domainController,
      controlStateStore: controlStateStore,
      statusSnapshotStore: statusSnapshotStore,
      availableOfflineMarksStore: marksStore,
      trashHoldStore: trashHoldStore,
      conflictResolutionIntentStore: conflictIntentStore,
      shareLinkHandoffStore: shareLinkHandoffStore,
      openUIRequestStore: openUIRequestStore,
      conflictHandoffStore: conflictHandoffStore,
      fileProviderStateStore: fileProviderStateStore
    )

    self.adapter = try OutpostDriveReplicatedExtensionAdapter(
      domain: domain,
      config: config,
      layout: layout,
      service: fileProviderService,
      availableOfflineMarksStore: marksStore,
      controlStateStore: controlStateStore,
      conflictResolutionIntentStore: conflictIntentStore,
      trashHoldStore: trashHoldStore,
      shareLinkHandoffStore: shareLinkHandoffStore,
      openUIRequestStore: openUIRequestStore,
      revocationCoordinator: revocationCoordinator,
      shareLinkService: shareLinkService,
      companionWaker: companionWaker,
      userDefaults: defaults,
      temporaryDirectoryProvider: { fpTemp },
      workingSetSignaler: { wsSignals.increment() }
    )

    self.cliIO = IntegrationCLIStandardIO()
    self.cliPasteboard = IntegrationPasteboard()
      let mpPath = mountpointURL.path
      self.cliServices = OutpostDriveCLIServices.makeForTesting(
      config: config,
      layout: layout,
      authStore: authStore,
      customCAStore: customCAStore,
      domainController: domainController,
      materializedClient: materializedClient,
      xpcClient: nil,
      urlOpener: NoOpDriveURLOpener(),
      pasteboard: cliPasteboard,
      fileOpener: IntegrationNoOpFileOpener(),
      io: cliIO,
      currentDirectoryProvider: { mpPath },
      homeDirectoryURL: homeURL,
      appVersion: appVersion
    )
  }

  /// Signs into `server` via real RFC 8252 loopback OAuth PKCE (`S256`) + browser consent.
  @discardableResult
  func signInViaLoopbackPKCE(
    server: LiveOutpostServer,
    adminSession: LiveOutpostServer.AdminSession,
    deviceName: String = "MacBook-Integration-CI",
    appVersion: String = "0.1.0-integration"
  ) async throws -> DriveOAuthLoginResult {
    let options = DriveOAuthLoginOptions(
      instanceUrl: server.baseURL,
      noBrowser: true,
      deviceName: deviceName,
      devicePlatform: "macos",
      appVersion: appVersion
    )
    let pending = try await oauthService.startLogin(options: options)
    async let approvalTask: Void = server.approveOAuthAuthorizeURL(pending.authorizationURL, session: adminSession)
    let result = try await oauthService.completeLoginWaitingForCallback(
      pending,
      timeoutSeconds: 20.0,
      onBeforeSaveAccount: { [revocationCoordinator] account in
        _ = try await revocationCoordinator.reconcileAccountOnSignIn(account)
      }
    )
    try await approvalTask
    _ = try await domainController.registerDomain()
    return result
  }

  func makeLiveSSEClient(
    debounceSeconds: TimeInterval = 0.05,
    onAuthRevoked: (@Sendable (String) async -> Void)? = nil,
    onConfirmedRevocation: (@Sendable (DriveRevocationAction) async -> Void)? = nil,
    onConnectionStateChanged: (@Sendable (Bool) async -> Void)? = nil,
    onEvent: (@Sendable (DriveSSEEvent) async -> Void)? = nil
  ) -> DriveSSEClient {
    let transport = URLSessionDriveSSETransport(sessionFactory: sessionFactory)
    return DriveSSEClient(
      authStore: authStore,
      controlStateStore: controlStateStore,
      domainController: domainController,
      transport: transport,
      configuration: DriveSSEClientConfiguration(debounceSeconds: debounceSeconds),
      onAuthRevoked: onAuthRevoked,
      onConfirmedRevocation: onConfirmedRevocation,
      onConnectionStateChanged: onConnectionStateChanged,
      onEvent: onEvent
    )
  }

  func cleanup() {
    adapter.invalidate()
    UserDefaults(suiteName: userDefaultsSuiteName)?.removePersistentDomain(forName: userDefaultsSuiteName)
    try? FileManager.default.removeItem(at: rootDir)
  }
}

// MARK: - Async Adapter Test Helpers (Zero Sleep)

final class IntegrationStubFileProviderItem: NSObject, NSFileProviderItem, @unchecked Sendable {
  let itemIdentifier: NSFileProviderItemIdentifier
  let parentItemIdentifier: NSFileProviderItemIdentifier
  let filename: String
  let contentType: UTType
  let documentSize: NSNumber?
  let contentModificationDate: Date?
  let itemVersion: NSFileProviderItemVersion

  init(
    identifier: String = "local-new-\(UUID().uuidString.lowercased())",
    parentIdentifier: NSFileProviderItemIdentifier = .rootContainer,
    filename: String,
    contentType: UTType = .plainText,
    documentSize: Int64? = nil,
    contentModificationDate: Date? = Date(),
    contentVersion: Data = Data(),
    metadataVersion: Data = Data()
  ) {
    self.itemIdentifier = identifier == FileProviderConstants.rootIdentifier
      ? .rootContainer
      : NSFileProviderItemIdentifier(identifier)
    self.parentItemIdentifier = parentIdentifier
    self.filename = filename
    self.contentType = contentType
    self.documentSize = documentSize.map(NSNumber.init(value:))
    self.contentModificationDate = contentModificationDate
    self.itemVersion = NSFileProviderItemVersion(contentVersion: contentVersion, metadataVersion: metadataVersion)
    super.init()
  }
}

private final class IntegrationBox<T>: @unchecked Sendable {
  let value: T
  init(_ value: T) { self.value = value }
}

private final class IntegrationEnumObserver: NSObject, NSFileProviderEnumerationObserver, @unchecked Sendable {
  private let lock = NSLock()
  private var items: [NSFileProviderItem] = []
  private let continuation: CheckedContinuation<IntegrationBox<([NSFileProviderItem], NSFileProviderPage?)>, Error>
  private let gate = IntegrationOnceGate()

  init(continuation: CheckedContinuation<IntegrationBox<([NSFileProviderItem], NSFileProviderPage?)>, Error>) {
    self.continuation = continuation
    super.init()
  }

  func didEnumerate(_ updatedItems: [NSFileProviderItemProtocol]) {
    lock.withLock { items.append(contentsOf: updatedItems) }
  }

  func finishEnumerating(upTo nextPage: NSFileProviderPage?) {
    let boxed = IntegrationBox((lock.withLock { items }, nextPage))
    gate.runOnce { continuation.resume(returning: boxed) }
  }

  func finishEnumeratingWithError(_ error: Error) {
    gate.runOnce { continuation.resume(throwing: error) }
  }
}

private final class IntegrationChangeObserver: NSObject, NSFileProviderChangeObserver, @unchecked Sendable {
  private let lock = NSLock()
  private var updated: [NSFileProviderItem] = []
  private var deleted: [NSFileProviderItemIdentifier] = []
  private let continuation: CheckedContinuation<IntegrationBox<([NSFileProviderItem], [NSFileProviderItemIdentifier], NSFileProviderSyncAnchor, Bool)>, Error>
  private let gate = IntegrationOnceGate()

  init(continuation: CheckedContinuation<IntegrationBox<([NSFileProviderItem], [NSFileProviderItemIdentifier], NSFileProviderSyncAnchor, Bool)>, Error>) {
    self.continuation = continuation
    super.init()
  }

  func didUpdate(_ updatedItems: [NSFileProviderItemProtocol]) {
    lock.withLock { updated.append(contentsOf: updatedItems) }
  }

  func didDeleteItems(withIdentifiers deletedItemIdentifiers: [NSFileProviderItemIdentifier]) {
    lock.withLock { deleted.append(contentsOf: deletedItemIdentifiers) }
  }

  func finishEnumeratingChanges(upTo anchor: NSFileProviderSyncAnchor, moreComing: Bool) {
    let (u, d) = lock.withLock { (updated, deleted) }
    let boxed = IntegrationBox((u, d, anchor, moreComing))
    gate.runOnce { continuation.resume(returning: boxed) }
  }

  func finishEnumeratingWithError(_ error: Error) {
    gate.runOnce { continuation.resume(throwing: error) }
  }
}

extension OutpostDriveReplicatedExtensionAdapter {
  func enumerateAllItemsAsync(container: NSFileProviderItemIdentifier) async throws -> [NSFileProviderItem] {
    let enumerator = try enumerator(for: container, request: NSFileProviderRequest())
    defer { enumerator.invalidate() }
    var page = NSFileProviderPage(NSFileProviderPage.initialPageSortedByName as Data)
    var collected: [NSFileProviderItem] = []
    while true {
      let boxed: IntegrationBox<([NSFileProviderItem], NSFileProviderPage?)> = try await withCheckedThrowingContinuation { cont in
        let observer = IntegrationEnumObserver(continuation: cont)
        enumerator.enumerateItems(for: observer, startingAt: page)
      }
      let (batch, nextPage) = boxed.value
      collected.append(contentsOf: batch)
      guard let nextPage else { return collected }
      page = nextPage
    }
  }

  func currentSyncAnchorAsync(container: NSFileProviderItemIdentifier = .workingSet) async throws -> NSFileProviderSyncAnchor? {
    let enumerator = try enumerator(for: container, request: NSFileProviderRequest())
    defer { enumerator.invalidate() }
    return await withCheckedContinuation { cont in
      if let fn = enumerator.currentSyncAnchor {
        fn { anchor in
          cont.resume(returning: anchor)
        }
      } else {
        cont.resume(returning: nil)
      }
    }
  }

  func enumerateChangesAsync(
    since anchor: NSFileProviderSyncAnchor,
    container: NSFileProviderItemIdentifier = .workingSet
  ) async throws -> (updated: [NSFileProviderItem], deleted: [NSFileProviderItemIdentifier], nextAnchor: NSFileProviderSyncAnchor, moreComing: Bool) {
    let enumerator = try enumerator(for: container, request: NSFileProviderRequest())
    defer { enumerator.invalidate() }
    let boxed: IntegrationBox<([NSFileProviderItem], [NSFileProviderItemIdentifier], NSFileProviderSyncAnchor, Bool)> = try await withCheckedThrowingContinuation { cont in
      let observer = IntegrationChangeObserver(continuation: cont)
      if let fn = enumerator.enumerateChanges {
        fn(observer, anchor)
      } else {
        cont.resume(throwing: LiveOutpostIntegrationError.httpFailure("Enumerator does not implement enumerateChanges"))
      }
    }
    let raw = boxed.value
    return (updated: raw.0, deleted: raw.1, nextAnchor: raw.2, moreComing: raw.3)
  }

  func createItemAsync(
    template: NSFileProviderItem,
    fields: NSFileProviderItemFields,
    contents: URL?,
    options: NSFileProviderCreateItemOptions = []
  ) async throws -> (item: NSFileProviderItem?, remainingFields: NSFileProviderItemFields, shouldFetch: Bool, progress: Progress) {
    var returnedProgress: Progress?
    let boxed: IntegrationBox<(NSFileProviderItem?, NSFileProviderItemFields, Bool)> = try await withCheckedThrowingContinuation { cont in
      returnedProgress = createItem(
        basedOn: template,
        fields: fields,
        contents: contents,
        options: options,
        request: NSFileProviderRequest()
      ) { item, remaining, shouldFetch, error in
        if let error {
          cont.resume(throwing: error)
        } else {
          cont.resume(returning: IntegrationBox((item, remaining, shouldFetch)))
        }
      }
    }
    let tuple = boxed.value
    return (tuple.0, tuple.1, tuple.2, returnedProgress!)
  }

  func modifyItemAsync(
    item: NSFileProviderItem,
    baseVersion: NSFileProviderItemVersion,
    changedFields: NSFileProviderItemFields,
    contents: URL?,
    options: NSFileProviderModifyItemOptions = []
  ) async throws -> (item: NSFileProviderItem?, remainingFields: NSFileProviderItemFields, shouldFetch: Bool) {
    let boxed: IntegrationBox<(NSFileProviderItem?, NSFileProviderItemFields, Bool)> = try await withCheckedThrowingContinuation { cont in
      _ = modifyItem(
        item,
        baseVersion: baseVersion,
        changedFields: changedFields,
        contents: contents,
        options: options,
        request: NSFileProviderRequest()
      ) { updated, remaining, shouldFetch, error in
        if let error {
          cont.resume(throwing: error)
        } else {
          cont.resume(returning: IntegrationBox((updated, remaining, shouldFetch)))
        }
      }
    }
    let tuple = boxed.value
    return (item: tuple.0, remainingFields: tuple.1, shouldFetch: tuple.2)
  }

  func deleteItemAsync(
    identifier: NSFileProviderItemIdentifier,
    baseVersion: NSFileProviderItemVersion,
    options: NSFileProviderDeleteItemOptions = []
  ) async throws {
    try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
      _ = deleteItem(
        identifier: identifier,
        baseVersion: baseVersion,
        options: options,
        request: NSFileProviderRequest()
      ) { error in
        if let error {
          cont.resume(throwing: error)
        } else {
          cont.resume(returning: ())
        }
      }
    }
  }

  func fetchContentsAsync(
    identifier: NSFileProviderItemIdentifier,
    version: NSFileProviderItemVersion? = nil
  ) async throws -> (url: URL, item: NSFileProviderItem) {
    let boxed: IntegrationBox<(URL, NSFileProviderItem)> = try await withCheckedThrowingContinuation { cont in
      _ = fetchContents(for: identifier, version: version, request: NSFileProviderRequest()) { url, item, error in
        if let error {
          cont.resume(throwing: error)
        } else if let url, let item {
          cont.resume(returning: IntegrationBox((url, item)))
        } else {
          cont.resume(throwing: LiveOutpostIntegrationError.httpFailure("fetchContents returned nil without error"))
        }
      }
    }
    let tuple = boxed.value
    return (url: tuple.0, item: tuple.1)
  }

  func fetchPartialContentsAsync(
    identifier: NSFileProviderItemIdentifier,
    version: NSFileProviderItemVersion,
    minimalRange: NSRange,
    aligningTo alignment: Int,
    options: NSFileProviderFetchContentsOptions = []
  ) async throws -> (url: URL, item: NSFileProviderItem, retrievedRange: NSRange) {
    let boxed: IntegrationBox<(URL, NSFileProviderItem, NSRange)> = try await withCheckedThrowingContinuation { cont in
      _ = fetchPartialContents(
        for: identifier,
        version: version,
        request: NSFileProviderRequest(),
        minimalRange: minimalRange,
        aligningTo: alignment,
        options: options
      ) { url, item, range, _, error in
        if let error {
          cont.resume(throwing: error)
        } else if let url, let item {
          cont.resume(returning: IntegrationBox((url, item, range)))
        } else {
          cont.resume(throwing: LiveOutpostIntegrationError.httpFailure("fetchPartialContents returned nil without error"))
        }
      }
    }
    let tuple = boxed.value
    return (url: tuple.0, item: tuple.1, retrievedRange: tuple.2)
  }
}
