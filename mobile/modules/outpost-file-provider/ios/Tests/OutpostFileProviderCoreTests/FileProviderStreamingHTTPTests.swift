import Foundation
import Network
import Security
import XCTest

@testable import OutpostAuthStoreCore
@testable import OutpostFileProviderCore
@testable import OutpostTusCore

// MARK: - Controllable Local HTTP / TLS Test Server (Zero Thread.sleep)

private enum StreamingTestTLSFixture {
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
    CN = Outpost FP Test CA \(prefix)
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
    CN = outpost-fp-\(prefix)
    [v3_req]
    basicConstraints = critical,CA:FALSE
    keyUsage = critical,digitalSignature,keyEncipherment
    extendedKeyUsage = serverAuth
    subjectAltName = IP:127.0.0.1,DNS:localhost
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
      throw NSError(domain: "StreamingTestTLSFixture", code: Int(p.terminationStatus), userInfo: [NSLocalizedDescriptionKey: msg])
    }
  }
}

private final class ControllableLocalServer: @unchecked Sendable {
  struct ParsedRequest: Sendable {
    let method: String
    let path: String
    let headers: [String: String]
    let body: Data
  }

  private let listener: NWListener
  private let queue = DispatchQueue(label: "com.tumbleweedlabs.outpost.fp.test-server", attributes: .concurrent)
  private let onConnection: (NWConnection) -> Void
  private let lock = NSLock()
  private var connections: [ObjectIdentifier: NWConnection] = [:]
  private(set) var port: UInt16 = 0
  let scheme: String

  var baseURL: String { "\(scheme)://127.0.0.1:\(port)" }

  init(
    tlsIdentity: SecIdentity? = nil,
    onConnection: @escaping (NWConnection) -> Void
  ) throws {
    self.onConnection = onConnection
    self.scheme = tlsIdentity == nil ? "http" : "https"

    let tcp = NWProtocolTCP.Options()
    let params: NWParameters
    if let tlsIdentity {
      let tls = NWProtocolTLS.Options()
      guard let secId = sec_identity_create(tlsIdentity) else {
        throw NSError(domain: "ControllableLocalServer", code: 1)
      }
      sec_protocol_options_set_local_identity(tls.securityProtocolOptions, secId)
      params = NWParameters(tls: tls, tcp: tcp)
    } else {
      params = NWParameters(tls: nil, tcp: tcp)
    }
    params.allowLocalEndpointReuse = true
    params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)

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
      throw NSError(domain: "ControllableLocalServer", code: 2)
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
    onConnection(conn)
  }

  private func drop(_ id: ObjectIdentifier) {
    lock.lock()
    connections.removeValue(forKey: id)
    lock.unlock()
  }

  static func readFullRequest(from conn: NWConnection, completion: @escaping (ParsedRequest?) -> Void) {
    func loop(_ acc: Data) {
      conn.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, isComplete, error in
        var next = acc
        if let data, !data.isEmpty { next.append(data) }
        if let parsed = tryParse(next) {
          completion(parsed)
          return
        }
        if isComplete || error != nil {
          completion(nil)
          return
        }
        loop(next)
      }
    }
    loop(Data())
  }

  static func readHeadersOnly(from conn: NWConnection, completion: @escaping (String?) -> Void) {
    let delim = Data("\r\n\r\n".utf8)
    func loop(_ acc: Data) {
      conn.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { data, _, isComplete, error in
        var next = acc
        if let data, !data.isEmpty { next.append(data) }
        if let range = next.range(of: delim) {
          completion(String(data: next[..<range.lowerBound], encoding: .utf8))
          return
        }
        if isComplete || error != nil {
          completion(nil)
          return
        }
        loop(next)
      }
    }
    loop(Data())
  }

  private static func tryParse(_ data: Data) -> ParsedRequest? {
    let delim = Data("\r\n\r\n".utf8)
    guard let end = data.range(of: delim),
          let head = String(data: data[..<end.lowerBound], encoding: .utf8) else { return nil }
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
      return ParsedRequest(method: String(parts[0]), path: String(parts[1]), headers: headers, body: Data(bodySlice.prefix(expected)))
    }
    return ParsedRequest(method: String(parts[0]), path: String(parts[1]), headers: headers, body: Data(bodySlice))
  }
}

// MARK: - Tests

final class FileProviderStreamingHTTPTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-fp-stream-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  func testMobileModePreserves300sResourceCapWhileDriveModeUsesIdleTimeoutOnly() {
    let mobileClient = URLSessionFileProviderHttpClient()
    XCTAssertEqual(mobileClient.transferMode, .mobile)
    XCTAssertEqual(mobileClient.transferSessionConfiguration.timeoutIntervalForRequest, 30.0)
    XCTAssertEqual(mobileClient.transferSessionConfiguration.timeoutIntervalForResource, 300.0)

    let driveClient = URLSessionFileProviderHttpClient(
      mode: .drive,
      transferIdleTimeoutSeconds: 45.0
    )
    XCTAssertEqual(driveClient.transferMode, .drive)
    XCTAssertEqual(driveClient.transferSessionConfiguration.timeoutIntervalForRequest, 45.0)
    XCTAssertEqual(
      driveClient.transferSessionConfiguration.timeoutIntervalForResource,
      OutpostURLSessionFactory.unboundedResourceTimeoutSeconds
    )
    XCTAssertGreaterThan(driveClient.transferSessionConfiguration.timeoutIntervalForResource, 300.0)
  }

  func testDriveStreamingDownloadForwardsLiveProgressAndWritesExactFile() throws {
    let chunk1 = Data(repeating: 0x41, count: 65_536)
    let chunk2 = Data(repeating: 0x42, count: 65_536)
    let totalSize = chunk1.count + chunk2.count
    let allowChunk2 = DispatchSemaphore(value: 0)

    let server = try ControllableLocalServer { conn in
      ControllableLocalServer.readFullRequest(from: conn) { req in
        guard req != nil else { conn.cancel(); return }
        let header = "HTTP/1.1 200 OK\r\nContent-Length: \(totalSize)\r\nX-Outpost-Write-ETag: \"w-stream-1\"\r\nConnection: close\r\n\r\n"
        var firstBurst = Data(header.utf8)
        firstBurst.append(chunk1)
        conn.send(content: firstBurst, completion: .contentProcessed { _ in
          // Wait for client's live Progress observer to see partial bytes before sending chunk 2!
          _ = allowChunk2.wait(timeout: .now() + 10.0)
          conn.send(content: chunk2, isComplete: true, completion: .contentProcessed { _ in
            conn.cancel()
          })
        })
      }
    }
    defer {
      allowChunk2.signal()
      server.stop()
    }

    let client = URLSessionFileProviderHttpClient(mode: .drive, transferIdleTimeoutSeconds: 10.0)
    let destURL = tempDir.appendingPathComponent("downloaded.bin")
    let progress = Progress(totalUnitCount: -1)

    let obsLock = NSLock()
    var observedIntermediate: Int64?
    var releasedChunk2 = false
    let observation = progress.observe(\.completedUnitCount, options: [.new]) { prog, _ in
      let completed = prog.completedUnitCount
      obsLock.lock()
      if completed > 0 && completed < Int64(totalSize) && !releasedChunk2 {
        observedIntermediate = completed
        releasedChunk2 = true
        obsLock.unlock()
        allowChunk2.signal()
        return
      }
      obsLock.unlock()
    }
    defer { observation.invalidate() }

    let response = try client.downloadToFile(
      FileProviderHttpRequest(method: "GET", url: URL(string: "\(server.baseURL)/file")!),
      destinationURL: destURL,
      progress: progress
    )

    XCTAssertEqual(response.statusCode, 200)
    XCTAssertEqual(response.headerValue("X-Outpost-Write-ETag"), "\"w-stream-1\"")
    XCTAssertEqual(response.fileURL, destURL)

    obsLock.lock()
    let intermediate = observedIntermediate
    obsLock.unlock()
    XCTAssertNotNil(intermediate, "Expected live intermediate byte count before transfer completed")
    if let intermediate {
      XCTAssertGreaterThan(intermediate, 0)
      XCTAssertLessThan(intermediate, Int64(totalSize))
    }
    XCTAssertEqual(progress.totalUnitCount, Int64(totalSize))
    XCTAssertEqual(progress.completedUnitCount, Int64(totalSize))
    XCTAssertEqual(try Data(contentsOf: destURL), chunk1 + chunk2)
  }

  func testDriveStreamingDownloadCancelsUnderlyingTaskViaProgressCancellationHandler() throws {
    let totalSize = 262_144
    let firstBurstBytes = Data(repeating: 0x55, count: 32_768)
    let holdOpen = DispatchSemaphore(value: 0)

    let server = try ControllableLocalServer { conn in
      ControllableLocalServer.readFullRequest(from: conn) { req in
        guard req != nil else { conn.cancel(); return }
        let header = "HTTP/1.1 200 OK\r\nContent-Length: \(totalSize)\r\nConnection: close\r\n\r\n"
        var burst = Data(header.utf8)
        burst.append(firstBurstBytes)
        conn.send(content: burst, completion: .contentProcessed { _ in
          // Intentionally stall until test tears down so cancellation must abort the active task.
          _ = holdOpen.wait(timeout: .now() + 10.0)
          conn.cancel()
        })
      }
    }
    defer {
      holdOpen.signal()
      server.stop()
    }

    let client = URLSessionFileProviderHttpClient(mode: .drive, transferIdleTimeoutSeconds: 10.0)
    let destURL = tempDir.appendingPathComponent("cancelled.bin")
    let progress = Progress(totalUnitCount: -1)

    let cancelOnceLock = NSLock()
    var cancelled = false
    let observation = progress.observe(\.completedUnitCount, options: [.new]) { prog, _ in
      guard prog.completedUnitCount > 0 else { return }
      cancelOnceLock.lock()
      let shouldCancel = !cancelled
      cancelled = true
      cancelOnceLock.unlock()
      if shouldCancel {
        prog.cancel()
      }
    }
    defer { observation.invalidate() }

    XCTAssertThrowsError(
      try client.downloadToFile(
        FileProviderHttpRequest(method: "GET", url: URL(string: "\(server.baseURL)/slow")!),
        destinationURL: destURL,
        progress: progress
      )
    ) { error in
      let urlError = error as? URLError
      XCTAssertEqual(urlError?.code, .cancelled, "Expected URLError.cancelled, got \(error)")
    }
    XCTAssertTrue(progress.isCancelled)
    XCTAssertFalse(FileManager.default.fileExists(atPath: destURL.path))
  }

  func testDriveStreamingDownloadTimesOutOnIdleStallWithoutResourceCap() throws {
    let holdOpen = DispatchSemaphore(value: 0)
    let firstBytesObserved = DispatchSemaphore(value: 0)
    let server = try ControllableLocalServer { conn in
      ControllableLocalServer.readFullRequest(from: conn) { req in
        guard req != nil else { conn.cancel(); return }
        let header = "HTTP/1.1 200 OK\r\nContent-Length: 131072\r\nConnection: close\r\n\r\n"
        var burst = Data(header.utf8)
        burst.append(Data(repeating: 0x33, count: 65_536))
        conn.send(content: burst, completion: .contentProcessed { _ in
          // Wait until client actually observes initial bytes, then hold open until idle timeout fires.
          _ = holdOpen.wait(timeout: .now() + 10.0)
          conn.cancel()
        })
      }
    }
    defer {
      holdOpen.signal()
      server.stop()
    }

    let client = URLSessionFileProviderHttpClient(
      mode: .drive,
      transferIdleTimeoutSeconds: 0.3
    )
    let destURL = tempDir.appendingPathComponent("stalled.bin")
    let progress = Progress(totalUnitCount: -1)
    let seenLock = NSLock()
    var sawInitialBytes = false
    let observation = progress.observe(\.completedUnitCount, options: [.new]) { prog, _ in
      guard prog.completedUnitCount > 0 else { return }
      seenLock.lock()
      let first = !sawInitialBytes
      sawInitialBytes = true
      seenLock.unlock()
      if first {
        firstBytesObserved.signal()
      }
    }
    defer { observation.invalidate() }

    XCTAssertThrowsError(
      try client.downloadToFile(
        FileProviderHttpRequest(method: "GET", url: URL(string: "\(server.baseURL)/stall")!),
        destinationURL: destURL,
        progress: progress
      )
    ) { error in
      let urlError = error as? URLError
      XCTAssertEqual(urlError?.code, .timedOut, "Expected URLError.timedOut, got \(error)")
    }
    XCTAssertEqual(
      firstBytesObserved.wait(timeout: .now() + 1.0),
      .success,
      "Idle timeout must fire only after initial bytes started flowing"
    )
  }

  func testDownloadErrorBodyDoesNotAdvanceProgress() throws {
    let errorBody = Data(repeating: 0x45, count: 2048)
    let server = try ControllableLocalServer { conn in
      ControllableLocalServer.readFullRequest(from: conn) { req in
        guard req != nil else { conn.cancel(); return }
        let head = "HTTP/1.1 401 Unauthorized\r\nContent-Length: \(errorBody.count)\r\nConnection: close\r\n\r\n"
        var out = Data(head.utf8)
        out.append(errorBody)
        conn.send(content: out, isComplete: true, completion: .contentProcessed { _ in conn.cancel() })
      }
    }
    defer { server.stop() }

    let client = URLSessionFileProviderHttpClient(mode: .drive)
    let destURL = tempDir.appendingPathComponent("err-body.bin")
    let progress = Progress(totalUnitCount: 1000)
    let resp = try client.downloadToFile(
      FileProviderHttpRequest(method: "GET", url: URL(string: "\(server.baseURL)/unauth")!),
      destinationURL: destURL,
      progress: progress
    )
    XCTAssertEqual(resp.statusCode, 401)
    XCTAssertNil(resp.fileURL)
    XCTAssertEqual(progress.completedUnitCount, 0, "Error response body must not move download Progress")
  }

  func testDriveStreamingUploadForwardsLiveProgressAndCancelsViaProgress() throws {
    // 6 MiB file exceeds loopback TCP socket buffers so pausing server reads forces
    // deterministic TCP backpressure and proves live intermediate `didSendBodyData` progress!
    let totalSize = 6 * 1024 * 1024
    let payload = Data((0..<totalSize).map { UInt8($0 & 0xFF) })
    let srcURL = tempDir.appendingPathComponent("upload-src.bin")
    try payload.write(to: srcURL)

    // 1. Streaming upload completes and reports live intermediate + final byte counts to Progress.
    let allowServerDrain = DispatchSemaphore(value: 0)
    let receivedLock = NSLock()
    var receivedBody = Data()
    let okServer = try ControllableLocalServer { conn in
      // Read just headers + initial chunk, then wait for KVO to observe intermediate progress!
      let delim = Data("\r\n\r\n".utf8)
      func readMore(_ acc: Data, headerEnd: Data.Index?, expectedLen: Int, pausedOnce: Bool) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, isComplete, error in
          var next = acc
          if let data, !data.isEmpty { next.append(data) }
          var hEnd = headerEnd
          var expLen = expectedLen
          if hEnd == nil, let range = next.range(of: delim) {
            hEnd = range.upperBound
            if let head = String(data: next[..<range.lowerBound], encoding: .utf8) {
              for line in head.components(separatedBy: "\r\n") {
                if line.lowercased().hasPrefix("content-length:") {
                  expLen = Int(line.split(separator: ":").last?.trimmingCharacters(in: .whitespaces) ?? "") ?? 0
                }
              }
            }
          }
          if let hEnd {
            let bodyCount = next.distance(from: hEnd, to: next.endIndex)
            if bodyCount >= expLen {
              receivedLock.lock()
              receivedBody = Data(next[hEnd..<next.index(hEnd, offsetBy: expLen)])
              receivedLock.unlock()
              let respBody = Data("{\"id\":\"itm_up_1\"}".utf8)
              let raw = "HTTP/1.1 200 OK\r\nContent-Length: \(respBody.count)\r\nConnection: close\r\n\r\n"
              var out = Data(raw.utf8)
              out.append(respBody)
              conn.send(content: out, isComplete: true, completion: .contentProcessed { _ in conn.cancel() })
              return
            }
            if !pausedOnce && bodyCount >= 65_536 {
              _ = allowServerDrain.wait(timeout: .now() + 10.0)
              readMore(next, headerEnd: hEnd, expectedLen: expLen, pausedOnce: true)
              return
            }
          }
          if isComplete || error != nil {
            conn.cancel()
            return
          }
          readMore(next, headerEnd: hEnd, expectedLen: expLen, pausedOnce: pausedOnce)
        }
      }
      readMore(Data(), headerEnd: nil, expectedLen: 0, pausedOnce: false)
    }
    defer {
      allowServerDrain.signal()
      okServer.stop()
    }

    let client = URLSessionFileProviderHttpClient(mode: .drive, transferIdleTimeoutSeconds: 10.0)
    let uploadProgress = Progress(totalUnitCount: -1)
    let midLock = NSLock()
    var intermediates: [Int64] = []
    var releasedDrain = false
    let uploadObs = uploadProgress.observe(\.completedUnitCount, options: [.new]) { prog, _ in
      let v = prog.completedUnitCount
      if v > 0 && v < Int64(payload.count) {
        midLock.lock()
        intermediates.append(v)
        let shouldRelease = !releasedDrain
        releasedDrain = true
        midLock.unlock()
        if shouldRelease {
          allowServerDrain.signal()
        }
      }
    }
    defer { uploadObs.invalidate() }

    let uploadResp = try client.uploadFile(
      FileProviderHttpRequest(
        method: "POST",
        url: URL(string: "\(okServer.baseURL)/upload")!,
        headers: ["Content-Type": "application/octet-stream"]
      ),
      fileURL: srcURL,
      progress: uploadProgress
    )
    XCTAssertEqual(uploadResp.statusCode, 200)
    XCTAssertEqual(uploadProgress.totalUnitCount, Int64(payload.count))
    XCTAssertEqual(uploadProgress.completedUnitCount, Int64(payload.count))
    midLock.lock()
    let seenUploadIntermediates = intermediates
    midLock.unlock()
    XCTAssertFalse(seenUploadIntermediates.isEmpty, "Expected live intermediate didSendBodyData progress during 6 MiB upload")
    receivedLock.lock()
    XCTAssertEqual(receivedBody, payload)
    receivedLock.unlock()

    // 2. Cancelling Progress mid-upload aborts the underlying URLSessionUploadTask promptly.
    let headersArrived = DispatchSemaphore(value: 0)
    let holdUploadConn = DispatchSemaphore(value: 0)
    let stalledUploadServer = try ControllableLocalServer { conn in
      ControllableLocalServer.readHeadersOnly(from: conn) { _ in
        headersArrived.signal()
        // Never send a response so the task stays live until progress.cancel() cancels it.
        _ = holdUploadConn.wait(timeout: .now() + 10.0)
        conn.cancel()
      }
    }
    defer {
      holdUploadConn.signal()
      stalledUploadServer.stop()
    }

    let cancelProgress = Progress(totalUnitCount: -1)
    let cancelQueue = DispatchQueue(label: "test.upload.cancel")
    cancelQueue.async {
      XCTAssertEqual(headersArrived.wait(timeout: .now() + 5.0), .success)
      cancelProgress.cancel()
    }

    XCTAssertThrowsError(
      try client.uploadFile(
        FileProviderHttpRequest(
          method: "POST",
          url: URL(string: "\(stalledUploadServer.baseURL)/upload-cancel")!,
          headers: ["Content-Type": "application/octet-stream"]
        ),
        fileURL: srcURL,
        progress: cancelProgress
      )
    ) { error in
      let urlError = error as? URLError
      XCTAssertEqual(urlError?.code, .cancelled, "Expected URLError.cancelled, got \(error)")
    }
    XCTAssertTrue(cancelProgress.isCancelled)
  }

  func testFileProviderHttpClientUsesInjectedCustomCAFactoryForAPIDownloadAndUpload() throws {
    let fixture = try StreamingTestTLSFixture.generateCAAndLeaf(in: tempDir, prefix: "fp-ca")
    let payload = Data("custom-ca-payload".utf8)
    let srcURL = tempDir.appendingPathComponent("ca-upload.txt")
    try payload.write(to: srcURL)
    let destURL = tempDir.appendingPathComponent("ca-download.txt")

    let tlsServer = try ControllableLocalServer(tlsIdentity: fixture.leafIdentity) { conn in
      ControllableLocalServer.readFullRequest(from: conn) { req in
        guard let req else { conn.cancel(); return }
        let body: Data
        if req.path == "/download" {
          body = payload
        } else if req.path == "/upload" {
          body = req.body
        } else {
          body = Data("{\"ok\":true}".utf8)
        }
        let head = "HTTP/1.1 200 OK\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
        var out = Data(head.utf8)
        out.append(body)
        conn.send(content: out, isComplete: true, completion: .contentProcessed { _ in conn.cancel() })
      }
    }
    defer { tlsServer.stop() }

    let customConfig = try OutpostTLSTrustConfiguration(pemString: fixture.caPEM)
    let pinnedClient = URLSessionFileProviderHttpClient(
      mode: .drive,
      sessionFactory: OutpostURLSessionFactory(trustConfiguration: customConfig)
    )

    let sendRes = try pinnedClient.send(
      FileProviderHttpRequest(method: "GET", url: URL(string: "\(tlsServer.baseURL)/api")!)
    )
    XCTAssertEqual(sendRes.statusCode, 200)

    let dlRes = try pinnedClient.downloadToFile(
      FileProviderHttpRequest(method: "GET", url: URL(string: "\(tlsServer.baseURL)/download")!),
      destinationURL: destURL,
      progress: Progress(totalUnitCount: -1)
    )
    XCTAssertEqual(dlRes.statusCode, 200)
    XCTAssertEqual(try Data(contentsOf: destURL), payload)

    let upRes = try pinnedClient.uploadFile(
      FileProviderHttpRequest(method: "POST", url: URL(string: "\(tlsServer.baseURL)/upload")!),
      fileURL: srcURL,
      progress: Progress(totalUnitCount: -1)
    )
    XCTAssertEqual(upRes.statusCode, 200)
    XCTAssertEqual(upRes.body, payload)

    // Wrong-CA client must surface URLError.serverCertificateUntrusted (never .cancelled)
    // across send, downloadToFile, and uploadFile!
    let wrongFixture = try StreamingTestTLSFixture.generateCAAndLeaf(in: tempDir, prefix: "fp-wrong-ca")
    let wrongConfig = try OutpostTLSTrustConfiguration(pemString: wrongFixture.caPEM)
    let wrongClient = URLSessionFileProviderHttpClient(
      mode: .drive,
      sessionFactory: OutpostURLSessionFactory(trustConfiguration: wrongConfig)
    )
    XCTAssertThrowsError(
      try wrongClient.send(FileProviderHttpRequest(method: "GET", url: URL(string: "\(tlsServer.baseURL)/api")!))
    ) { error in
      XCTAssertEqual((error as? URLError)?.code, .serverCertificateUntrusted, "Expected TLS error on send, got \(error)")
    }
    XCTAssertThrowsError(
      try wrongClient.downloadToFile(
        FileProviderHttpRequest(method: "GET", url: URL(string: "\(tlsServer.baseURL)/download")!),
        destinationURL: tempDir.appendingPathComponent("should-not-dl.txt"),
        progress: Progress(totalUnitCount: -1)
      )
    ) { error in
      XCTAssertEqual((error as? URLError)?.code, .serverCertificateUntrusted, "Expected TLS error on download, got \(error)")
    }
    XCTAssertThrowsError(
      try wrongClient.uploadFile(
        FileProviderHttpRequest(method: "POST", url: URL(string: "\(tlsServer.baseURL)/upload")!),
        fileURL: srcURL,
        progress: Progress(totalUnitCount: -1)
      )
    ) { error in
      XCTAssertEqual((error as? URLError)?.code, .serverCertificateUntrusted, "Expected TLS error on upload, got \(error)")
    }

    // System-only client must also reject the custom-CA server.
    let systemClient = URLSessionFileProviderHttpClient(
      mode: .drive,
      sessionFactory: OutpostURLSessionFactory(trustConfiguration: .systemDefault)
    )
    XCTAssertThrowsError(
      try systemClient.send(
        FileProviderHttpRequest(method: "GET", url: URL(string: "\(tlsServer.baseURL)/api")!)
      )
    ) { error in
      XCTAssertNotEqual((error as? URLError)?.code, .cancelled)
      XCTAssertNotEqual((error as? URLError)?.code, .timedOut)
    }
  }

  func testStreamingTusFileProviderUploaderStreamsDirectlyWithoutTUSKit() throws {
    let payload = Data((0..<70_000).map { UInt8(($0 * 17) & 0xFF) })
    let srcURL = tempDir.appendingPathComponent("large-drive.bin")
    try payload.write(to: srcURL)

    let stateLock = NSLock()
    var uploadedBytes = Data()
    var sawDriveHeader = false

    let tusServer = try ControllableLocalServer { conn in
      ControllableLocalServer.readFullRequest(from: conn) { req in
        guard let req else { conn.cancel(); return }
        if req.headers.first(where: { $0.key.lowercased() == "x-outpost-drive-protocol" })?.value == "1" {
          stateLock.lock()
          sawDriveHeader = true
          stateLock.unlock()
        }
        let head: String
        if req.method == "POST" && req.path == "/api/v1/uploads" {
          head = "HTTP/1.1 201 Created\r\nTus-Resumable: 1.0.0\r\nLocation: /api/v1/uploads/fp_1\r\nUpload-Offset: 0\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        } else if req.method == "PATCH" && req.path == "/api/v1/uploads/fp_1" {
          stateLock.lock()
          uploadedBytes.append(req.body)
          let cur = uploadedBytes.count
          stateLock.unlock()
          if cur == payload.count {
            head = "HTTP/1.1 204 No Content\r\nTus-Resumable: 1.0.0\r\nUpload-Offset: \(cur)\r\nX-Outpost-Item-Id: itm_tus_fp_1\r\nETag: \"w-tus-1\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
          } else {
            head = "HTTP/1.1 204 No Content\r\nTus-Resumable: 1.0.0\r\nUpload-Offset: \(cur)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
          }
        } else {
          head = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        }
        conn.send(content: Data(head.utf8), isComplete: true, completion: .contentProcessed { _ in conn.cancel() })
      }
    }
    defer { tusServer.stop() }

    let uploader = StreamingTusFileProviderUploader(
      tokenProvider: StaticTusTokenProvider(token: "tok_drive"),
      protocolHeaderName: "X-Outpost-Drive-Protocol",
      sessionFactory: OutpostURLSessionFactory()
    )
    let progress = Progress(totalUnitCount: -1)
    let outcome = try uploader.uploadViaTus(
      FileProviderTusUploadRequest(
        transferId: "tx_1",
        instanceUrl: tusServer.baseURL,
        sourceURL: srcURL,
        fileName: "large-drive.bin",
        parentId: "fld_root",
        byteSize: Int64(payload.count),
        chunkSizeBytes: 32_768,
        collision: "replace",
        ifMatch: "\"w-old-0\"",
        idempotencyKey: "33333333-3333-4333-8333-333333333333",
        protocolRevision: 1
      ),
      progress: progress
    )

    XCTAssertEqual(outcome, .completed(itemId: "itm_tus_fp_1", etag: "\"w-tus-1\""))
    XCTAssertEqual(progress.totalUnitCount, Int64(payload.count))
    XCTAssertEqual(progress.completedUnitCount, Int64(payload.count))
    stateLock.lock()
    XCTAssertEqual(uploadedBytes, payload)
    XCTAssertTrue(sawDriveHeader)
    stateLock.unlock()
  }

  func testStreamingTusUploaderMaps409OffsetMismatchToOfflineAndThrowsOnPermanentFailures() throws {
    let srcURL = tempDir.appendingPathComponent("err-map.bin")
    try Data("hello".utf8).write(to: srcURL)

    // 1. 409 upload_offset_mismatch (exhausting recoveries) maps to .offline, NOT .versionConflict or .nameCollision.
    let mismatchServer = try ControllableLocalServer { conn in
      ControllableLocalServer.readFullRequest(from: conn) { req in
        guard let req else { conn.cancel(); return }
        let raw: String
        if req.method == "POST" {
          raw = "HTTP/1.1 201 Created\r\nTus-Resumable: 1.0.0\r\nLocation: /api/v1/uploads/m1\r\nUpload-Offset: 0\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        } else if req.method == "HEAD" {
          raw = "HTTP/1.1 200 OK\r\nTus-Resumable: 1.0.0\r\nUpload-Offset: 0\r\nUpload-Length: 5\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        } else {
          let body = #"{"code":"upload_offset_mismatch","detail":"Offset mismatch."}"#
          raw = "HTTP/1.1 409 Conflict\r\nTus-Resumable: 1.0.0\r\nContent-Type: application/problem+json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
        }
        conn.send(content: Data(raw.utf8), isComplete: true, completion: .contentProcessed { _ in conn.cancel() })
      }
    }
    defer { mismatchServer.stop() }

    let uploader = StreamingTusFileProviderUploader(tokenProvider: StaticTusTokenProvider(token: "tok_1"))
    let mismatchOutcome = try uploader.uploadViaTus(
      FileProviderTusUploadRequest(
        transferId: "tx_m1",
        instanceUrl: mismatchServer.baseURL,
        sourceURL: srcURL,
        fileName: "err-map.bin",
        parentId: nil,
        byteSize: 5,
        collision: nil,
        ifMatch: nil,
        idempotencyKey: "55555555-5555-4555-8555-555555555555"
      )
    )
    if case .offline = mismatchOutcome {
      // Expected: retryable offset mismatch is NOT misclassified as a file conflict.
    } else {
      XCTFail("Expected .offline for exhausted upload_offset_mismatch, got \(mismatchOutcome)")
    }

    // 2. Permanent configuration/location errors throw instead of masquerading as .offline.
    XCTAssertThrowsError(
      try uploader.uploadViaTus(
        FileProviderTusUploadRequest(
          transferId: "tx_bad_url",
          instanceUrl: "http://remote-insecure.example.com",
          sourceURL: srcURL,
          fileName: "err-map.bin",
          parentId: nil,
          byteSize: 5,
          collision: nil,
          ifMatch: nil,
          idempotencyKey: "66666666-6666-4666-8666-666666666666"
        )
      )
    ) { error in
      guard case FileProviderError.invalidOperation = error else {
        XCTFail("Expected FileProviderError.invalidOperation, got \(error)")
        return
      }
    }
  }

  func testStreamingTusFileProviderUploaderDistinguishesConflictCollisionBusyAndNonConflict412() throws {
    let srcURL = tempDir.appendingPathComponent("split-outcomes.bin")
    try Data("payload-bytes".utf8).write(to: srcURL)

    func runAgainstSingleResponse(
      statusLine: String,
      body: String,
      extraHeaders: String = ""
    ) throws -> FileProviderTusUploadOutcome {
      let server = try ControllableLocalServer { conn in
        ControllableLocalServer.readFullRequest(from: conn) { req in
          guard req != nil else { conn.cancel(); return }
          let raw = "HTTP/1.1 \(statusLine)\r\nTus-Resumable: 1.0.0\r\n\(extraHeaders)Content-Type: application/problem+json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
          conn.send(content: Data(raw.utf8), isComplete: true, completion: .contentProcessed { _ in conn.cancel() })
        }
      }
      defer { server.stop() }
      let uploader = StreamingTusFileProviderUploader(tokenProvider: StaticTusTokenProvider(token: "tok_split"))
      return try uploader.uploadViaTus(
        FileProviderTusUploadRequest(
          transferId: "tx_split",
          instanceUrl: server.baseURL,
          sourceURL: srcURL,
          fileName: "split-outcomes.bin",
          parentId: nil,
          byteSize: 13,
          collision: nil,
          ifMatch: "\"w-base\"",
          idempotencyKey: "77777777-7777-4777-8777-777777777777"
        )
      )
    }

    // 1. 412 version_conflict -> .versionConflict(currentETag:)
    let conflictOutcome = try runAgainstSingleResponse(
      statusLine: "412 Precondition Failed",
      body: #"{"code":"version_conflict","detail":"Remote file changed.","current_etag":"\"w-server-9\""}"#
    )
    XCTAssertEqual(conflictOutcome, .versionConflict(currentETag: "\"w-server-9\""))

    // 2. Non-conflict 412s (tus_version_unsupported, bodyless 412, unknown 412 code)
    //    throw permanent .cannotSynchronize, NEVER .versionConflict
    XCTAssertThrowsError(
      try runAgainstSingleResponse(
        statusLine: "412 Precondition Failed",
        body: #"{"code":"tus_version_unsupported","detail":"Supply Tus-Resumable: 1.0.0."}"#
      )
    ) { error in
      XCTAssertEqual(
        error as? FileProviderError,
        .cannotSynchronize(reason: "Supply Tus-Resumable: 1.0.0.", conflictId: nil)
      )
    }

    XCTAssertThrowsError(
      try runAgainstSingleResponse(
        statusLine: "412 Precondition Failed",
        body: ""
      )
    ) { error in
      XCTAssertEqual(
        error as? FileProviderError,
        .cannotSynchronize(reason: "Request failed with HTTP 412", conflictId: nil)
      )
    }

    XCTAssertThrowsError(
      try runAgainstSingleResponse(
        statusLine: "412 Precondition Failed",
        body: #"{"code":"precondition_failed","detail":"Unsupported precondition."}"#
      )
    ) { error in
      XCTAssertEqual(
        error as? FileProviderError,
        .cannotSynchronize(reason: "Unsupported precondition.", conflictId: nil)
      )
    }

    // 3. 409 already_exists -> .nameCollision
    let collisionOutcome = try runAgainstSingleResponse(
      statusLine: "409 Conflict",
      body: #"{"code":"already_exists","detail":"An item with this name already exists."}"#
    )
    XCTAssertEqual(collisionOutcome, .nameCollision)

    // 4. 409 storage_job_conflict -> .storageJobConflict
    let busyOutcome = try runAgainstSingleResponse(
      statusLine: "409 Conflict",
      body: #"{"code":"storage_job_conflict","detail":"Check Activity & Uploads for the current storage operation."}"#
    )
    XCTAssertEqual(
      busyOutcome,
      .storageJobConflict("Check Activity & Uploads for the current storage operation.")
    )

    // 5. Permanent HTTP errors (404, 403, 413, 422, 507) throw typed FileProviderError values
    XCTAssertThrowsError(
      try runAgainstSingleResponse(
        statusLine: "404 Not Found",
        body: #"{"code":"not_found","detail":"Item deleted."}"#
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .noSuchItem(""))
    }

    XCTAssertThrowsError(
      try runAgainstSingleResponse(
        statusLine: "403 Forbidden",
        body: #"{"code":"storage_read_only","detail":"Read-only storage."}"#
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .readOnlyServer)
    }

    XCTAssertThrowsError(
      try runAgainstSingleResponse(
        statusLine: "413 Payload Too Large",
        body: #"{"code":"body_too_large","detail":"Too large."}"#
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .cannotSynchronize(reason: "Too large.", conflictId: nil))
    }

    XCTAssertThrowsError(
      try runAgainstSingleResponse(
        statusLine: "413 Payload Too Large",
        body: #"{"code":"upload_length_exceeded","detail":"Chunk bytes exceed Upload-Length."}"#
      )
    ) { error in
      XCTAssertEqual(
        error as? FileProviderError,
        .cannotSynchronize(reason: "Chunk bytes exceed Upload-Length.", conflictId: nil)
      )
    }

    XCTAssertThrowsError(
      try runAgainstSingleResponse(
        statusLine: "422 Unprocessable Entity",
        body: #"{"code":"invalid_name","detail":"Invalid filename."}"#
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .invalidName("Invalid filename."))
    }

    XCTAssertThrowsError(
      try runAgainstSingleResponse(
        statusLine: "507 Insufficient Storage",
        body: #"{"code":"insufficient_storage","detail":"Out of space."}"#
      )
    ) { error in
      XCTAssertEqual(error as? FileProviderError, .insufficientQuota("Out of space."))
    }
  }

  func testAuthStoreTusTokenProviderRefusesAccountOrInstanceSwitchMidUpload() throws {
    let authRoot = tempDir.appendingPathComponent("auth-switch", isDirectory: true)
    try FileManager.default.createDirectory(at: authRoot, withIntermediateDirectories: true)

    final class MemCreds: CredentialStorage, @unchecked Sendable {
      let lock = NSLock()
      var rec: AuthCredentialRecord?
      init(_ r: AuthCredentialRecord?) { self.rec = r }
      func read() -> CredentialReadResult { lock.lock(); defer { lock.unlock() }; return rec.map(CredentialReadResult.ok) ?? .empty }
      func save(_ record: AuthCredentialRecord) throws { lock.lock(); rec = record; lock.unlock() }
      func clear() throws { lock.lock(); rec = nil; lock.unlock() }
    }
    final class MemMarker: SignInMarkerStorage, @unchecked Sendable {
      let lock = NSLock()
      var marker: SignInMarker
      init(_ m: SignInMarker) { self.marker = m }
      func read() -> SignInMarker { lock.lock(); defer { lock.unlock() }; return marker }
      func write(_ m: SignInMarker) throws { lock.lock(); marker = m; lock.unlock() }
      func clear() throws { lock.lock(); marker = .signedOut; lock.unlock() }
    }
    final class MemInstall: InstallMarkerStorage, @unchecked Sendable {
      func exists() -> Bool { true }
      func write() throws {}
    }
    final class MemMeta: SharedMetadataStorage, @unchecked Sendable {
      func readCapabilities() -> SharedCapabilitiesMetadata? { nil }
      func writeCapabilities(_ metadata: SharedCapabilitiesMetadata) throws {}
      func readAppLock() -> SharedAppLockMetadata { .disabled }
      func writeAppLock(_ metadata: SharedAppLockMetadata) throws {}
      func readDriveFolderSnapshot() -> SharedDriveFolderSnapshot? { nil }
      func writeDriveFolderSnapshot(_ snapshot: SharedDriveFolderSnapshot) throws {}
      func clearShareHandoff() throws {}
      func clearAll() throws {}
    }
    final class NoLock: AuthLock, @unchecked Sendable {
      func withLock<T>(_ body: () throws -> T) throws -> T { try body() }
      func withLock<T>(timeout: TimeInterval?, _ body: () throws -> T) throws -> T { try body() }
    }
    final class StubAuthHTTP: AuthHttpClient, @unchecked Sendable {
      func postForm(url: URL, headers: [String: String], formFields: [(String, String)], cancelToken: RefreshCancelToken?) throws -> AuthHttpResponse {
        AuthHttpResponse(statusCode: 400, body: Data())
      }
    }

    let now = Date(timeIntervalSince1970: 1_750_000_000)
    let exp = OutpostAuthStoreCore.formatISO8601(now.addingTimeInterval(3600))
    let creds = MemCreds(
      AuthCredentialRecord(
        instanceUrl: "https://server-a.example.com",
        clientId: "outpost-drive",
        familyId: "fam_a",
        refreshToken: "ref_a",
        accessToken: "tok_alice",
        accessExpiresAt: exp,
        pendingAttemptId: nil
      )
    )
    let marker = MemMarker(
      SignInMarker(
        signedIn: true,
        instanceUrl: "https://server-a.example.com",
        familyId: "fam_a",
        userId: "usr_alice",
        updatedAt: OutpostAuthStoreCore.formatISO8601(now)
      )
    )
    let authStore = OutpostAuthStoreCore(
      lock: NoLock(),
      credentialStorage: creds,
      signInMarkerStorage: marker,
      installMarkerStorage: MemInstall(),
      sharedMetadataStorage: MemMeta(),
      httpClient: StubAuthHTTP(),
      clock: { now }
    )

    let provider = AuthStoreStreamingTusTokenProvider(authStore: authStore, clock: { now })

    // Initial request to server-a succeeds and binds to (server-a, usr_alice).
    XCTAssertEqual(
      try provider.accessToken(forInstanceUrl: "https://server-a.example.com", forceRefresh: false, staleAccessToken: nil),
      "tok_alice"
    )
    // Request for a different Instance origin is immediately rejected.
    XCTAssertNil(
      try provider.accessToken(forInstanceUrl: "https://server-b.example.com", forceRefresh: false, staleAccessToken: nil)
    )

    // Mid-upload switch to Bob on the SAME Instance -> must NOT return Bob's token to Alice's upload!
    try creds.save(
      AuthCredentialRecord(
        instanceUrl: "https://server-a.example.com",
        clientId: "outpost-drive",
        familyId: "fam_b",
        refreshToken: "ref_b",
        accessToken: "tok_bob",
        accessExpiresAt: exp,
        pendingAttemptId: nil
      )
    )
    try marker.write(
      SignInMarker(
        signedIn: true,
        instanceUrl: "https://server-a.example.com",
        familyId: "fam_b",
        userId: "usr_bob",
        updatedAt: OutpostAuthStoreCore.formatISO8601(now)
      )
    )
    XCTAssertNil(
      try provider.accessToken(forInstanceUrl: "https://server-a.example.com", forceRefresh: false, staleAccessToken: nil),
      "Switching users mid-upload must return nil instead of leaking the new user's token"
    )
  }

  func testFastUploadAndDownloadFinalizeProgressOn2xxCompletion() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "fp-progress-\(UUID().uuidString)",
      isDirectory: true
    )
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let payload = Data(repeating: 0x5A, count: 16_384)
    let srcURL = dir.appendingPathComponent("fast-upload.bin")
    let dstURL = dir.appendingPathComponent("fast-download.bin")
    try payload.write(to: srcURL)

    let server = try ControllableLocalServer { conn in
      func readUpload(_ acc: Data, headerEnd: Data.Index?, expectedLen: Int) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, isComplete, error in
          var next = acc
          if let data { next.append(data) }
          var hEnd = headerEnd
          var expLen = expectedLen
          if hEnd == nil, let sep = next.range(of: Data("\r\n\r\n".utf8)) {
            hEnd = sep.upperBound
            let headerText = String(decoding: next[..<sep.lowerBound], as: UTF8.self)
            if headerText.hasPrefix("GET ") {
              // Omit Content-Length so URLSession leaves totalUnitCount indeterminate (-1),
              // exercising finalizeProgressOnSuccess on 2xx download completion.
              let raw = "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n"
              var out = Data(raw.utf8)
              out.append(payload)
              conn.send(content: out, isComplete: true, completion: .contentProcessed { _ in conn.cancel() })
              return
            }
            for line in headerText.split(separator: "\r\n") {
              if line.lowercased().hasPrefix("content-length:") {
                expLen = Int(line.split(separator: ":", maxSplits: 1)[1].trimmingCharacters(in: .whitespaces)) ?? 0
              }
            }
          }
          if let hEnd, next.distance(from: hEnd, to: next.endIndex) >= expLen {
            let respBody = Data("{\"ok\":true}".utf8)
            let raw = "HTTP/1.1 200 OK\r\nContent-Length: \(respBody.count)\r\nConnection: close\r\n\r\n"
            var out = Data(raw.utf8)
            out.append(respBody)
            conn.send(content: out, isComplete: true, completion: .contentProcessed { _ in conn.cancel() })
            return
          }
          if isComplete || error != nil {
            conn.cancel()
            return
          }
          readUpload(next, headerEnd: hEnd, expectedLen: expLen)
        }
      }
      readUpload(Data(), headerEnd: nil, expectedLen: 0)
    }
    defer { server.stop() }

    let client = URLSessionFileProviderHttpClient(mode: .drive, transferIdleTimeoutSeconds: 10.0)

    let uploadProgress = Progress(totalUnitCount: -1)
    let uploadResp = try client.uploadFile(
      FileProviderHttpRequest(
        method: "POST",
        url: URL(string: "\(server.baseURL)/upload")!,
        headers: ["Content-Type": "application/octet-stream"]
      ),
      fileURL: srcURL,
      progress: uploadProgress
    )
    XCTAssertEqual(uploadResp.statusCode, 200)
    XCTAssertEqual(uploadProgress.totalUnitCount, Int64(payload.count))
    XCTAssertEqual(uploadProgress.completedUnitCount, Int64(payload.count))

    let downloadProgress = Progress(totalUnitCount: -1)
    let downloadResp = try client.downloadToFile(
      FileProviderHttpRequest(
        method: "GET",
        url: URL(string: "\(server.baseURL)/download")!
      ),
      destinationURL: dstURL,
      progress: downloadProgress
    )
    XCTAssertEqual(downloadResp.statusCode, 200)
    XCTAssertEqual(downloadProgress.totalUnitCount, Int64(payload.count))
    XCTAssertEqual(downloadProgress.completedUnitCount, Int64(payload.count))
    XCTAssertEqual(try Data(contentsOf: dstURL), payload)

    // Directly verify the stalled-progress case observed in CI where URLSession
    // completes with 200 OK after delivering only a partial didSendBodyData callback.
    let partialUpload = Progress(totalUnitCount: 6_291_456)
    partialUpload.completedUnitCount = 3_145_728
    URLSessionFileProviderHttpClient.finalizeProgressOnSuccess(
      partialUpload,
      fallbackByteCount: 6_291_456
    )
    XCTAssertEqual(partialUpload.totalUnitCount, 6_291_456)
    XCTAssertEqual(partialUpload.completedUnitCount, 6_291_456)

    let indeterminate = Progress(totalUnitCount: -1)
    URLSessionFileProviderHttpClient.finalizeProgressOnSuccess(
      indeterminate,
      fallbackByteCount: 16_384
    )
    XCTAssertEqual(indeterminate.totalUnitCount, 16_384)
    XCTAssertEqual(indeterminate.completedUnitCount, 16_384)

    let empty = Progress(totalUnitCount: -1)
    URLSessionFileProviderHttpClient.finalizeProgressOnSuccess(
      empty,
      fallbackByteCount: 0
    )
    XCTAssertEqual(empty.totalUnitCount, -1)
    XCTAssertEqual(empty.completedUnitCount, 0)
  }
}
