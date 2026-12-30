import Foundation
import Network
import XCTest
@testable import OutpostTusCore

private final class StatefulTusTestServer: @unchecked Sendable {
  struct Session {
    let id: String
    let filename: String
    let parentId: String?
    let collision: String?
    let ifMatch: String?
    let idempotencyKey: String?
    let totalLength: Int64
    var data: Data
    var committedItemId: String?
    var committedETag: String?
  }

  let lock = NSLock()
  var sessions: [String: Session] = [:]
  var requestLog: [(method: String, target: String, headers: [String: String])] = []
  var nextSessionCounter = 0
  var expectedToken: String = "tok_initial"
  var force412OnPostWithETag: String?
  var force409MismatchOnce = false
  var pauseBeforePatchNumber: Int?
  var patchNumber = 0
  let patchPausedSem = DispatchSemaphore(value: 0)
  let resumePausedPatchSem = DispatchSemaphore(value: 0)
  var stallPatchNumber: Int?
  let patchStalledSem = DispatchSemaphore(value: 0)
  let releaseStalledPatchSem = DispatchSemaphore(value: 0)

  private(set) var httpServer: LocalHTTPTestServer!
  var baseURLString: String { httpServer.baseURLString }

  init(tlsIdentity: SecIdentity? = nil) throws {
    self.httpServer = try LocalHTTPTestServer(tlsIdentity: tlsIdentity) { [weak self] req in
      guard let self else { return .simple(status: 500) }
      return self.handle(req)
    }
  }

  func stop() {
    resumePausedPatchSem.signal()
    releaseStalledPatchSem.signal()
    httpServer.stop()
  }

  private func handle(_ req: LocalHTTPTestServer.Request) -> LocalHTTPTestServer.ResponseAction {
    lock.lock()
    requestLog.append((req.method, req.target, req.headers))
    let expectedAuth = "Bearer \(expectedToken)"
    lock.unlock()

    guard req.header("Authorization") == expectedAuth else {
      return .simple(
        status: 401,
        headers: ["Content-Type": "application/problem+json"],
        body: Data(#"{"code":"unauthorized","detail":"Token expired."}"#.utf8)
      )
    }

    guard req.header("Tus-Resumable") == "1.0.0" else {
      return .simple(
        status: 412,
        headers: ["Tus-Version": "1.0.0", "Content-Type": "application/problem+json"],
        body: Data(#"{"code":"tus_version_unsupported","detail":"Supply Tus-Resumable: 1.0.0."}"#.utf8)
      )
    }

    if req.method == "POST" && req.target == "/api/v1/uploads" {
      return handleCreate(req)
    }
    if req.target.hasPrefix("/api/v1/uploads/") {
      let uploadId = String(req.target.dropFirst("/api/v1/uploads/".count))
      if req.method == "HEAD" {
        return handleHead(uploadId: uploadId)
      }
      if req.method == "PATCH" {
        return handlePatch(req, uploadId: uploadId)
      }
      if req.method == "DELETE" {
        lock.lock()
        sessions.removeValue(forKey: uploadId)
        lock.unlock()
        return .simple(status: 204, headers: ["Tus-Resumable": "1.0.0"])
      }
    }
    return .simple(status: 404)
  }

  private func handleCreate(_ req: LocalHTTPTestServer.Request) -> LocalHTTPTestServer.ResponseAction {
    lock.lock()
    let conflictETag = force412OnPostWithETag
    lock.unlock()
    if let conflictETag {
      let body = (try? JSONSerialization.data(withJSONObject: [
        "code": "version_conflict",
        "detail": "Remote file changed.",
        "current_etag": conflictETag,
      ])) ?? Data()
      return .simple(
        status: 412,
        headers: ["Tus-Resumable": "1.0.0", "ETag": conflictETag, "Content-Type": "application/problem+json"],
        body: body
      )
    }

    guard let lenStr = req.header("Upload-Length"), let totalLen = Int64(lenStr), totalLen >= 0 else {
      return .simple(status: 400)
    }
    let meta = parseMetadata(req.header("Upload-Metadata") ?? "")
    guard let filename = meta["filename"], !filename.isEmpty else {
      return .simple(status: 422)
    }

    lock.lock()
    nextSessionCounter += 1
    let id = "upl_\(nextSessionCounter)"
    sessions[id] = Session(
      id: id,
      filename: filename,
      parentId: meta["parent_id"],
      collision: meta["collision"],
      ifMatch: req.header("If-Match"),
      idempotencyKey: req.header("Idempotency-Key"),
      totalLength: totalLen,
      data: Data(),
      committedItemId: nil,
      committedETag: nil
    )
    lock.unlock()

    return .simple(
      status: 201,
      headers: [
        "Tus-Resumable": "1.0.0",
        "Location": "/api/v1/uploads/\(id)",
        "Upload-Offset": "0",
      ]
    )
  }

  private func handleHead(uploadId: String) -> LocalHTTPTestServer.ResponseAction {
    lock.lock()
    let session = sessions[uploadId]
    lock.unlock()
    guard let session else {
      return .simple(status: 404, headers: ["Tus-Resumable": "1.0.0"])
    }
    var headers: [String: String] = [
      "Tus-Resumable": "1.0.0",
      "Upload-Offset": String(session.data.count),
      "Upload-Length": String(session.totalLength),
      "Cache-Control": "no-store",
    ]
    if let itemId = session.committedItemId {
      headers["X-Outpost-Item-Id"] = itemId
    }
    if let etag = session.committedETag {
      headers["ETag"] = etag
    }
    return .simple(status: 200, headers: headers)
  }

  private func handlePatch(_ req: LocalHTTPTestServer.Request, uploadId: String) -> LocalHTTPTestServer.ResponseAction {
    guard req.header("Content-Type")?.lowercased().hasPrefix("application/offset+octet-stream") == true else {
      return .simple(status: 415)
    }
    guard let offsetStr = req.header("Upload-Offset"), let offset = Int64(offsetStr) else {
      return .simple(status: 400)
    }

    lock.lock()
    patchNumber += 1
    let currentPatch = patchNumber
    let shouldPause = (pauseBeforePatchNumber == currentPatch)
    let shouldStall = (stallPatchNumber == currentPatch)
    let shouldMismatch = force409MismatchOnce
    if shouldMismatch { force409MismatchOnce = false }
    lock.unlock()

    if shouldStall {
      return .custom { _, conn, _ in
        self.patchStalledSem.signal()
        _ = self.releaseStalledPatchSem.wait(timeout: .now() + 10.0)
        conn.cancel()
      }
    }

    if shouldPause {
      patchPausedSem.signal()
      _ = resumePausedPatchSem.wait(timeout: .now() + 10.0)
    }

    lock.lock()
    defer { lock.unlock() }
    guard var session = sessions[uploadId] else {
      return .simple(
        status: 404,
        headers: ["Tus-Resumable": "1.0.0", "Content-Type": "application/problem+json"],
        body: Data(#"{"code":"not_found","detail":"Upload session expired."}"#.utf8)
      )
    }

    let currentOffset = Int64(session.data.count)
    if shouldMismatch || offset != currentOffset {
      return .simple(
        status: 409,
        headers: [
          "Tus-Resumable": "1.0.0",
          "Upload-Offset": String(currentOffset),
          "Content-Type": "application/problem+json",
        ],
        body: Data(#"{"code":"upload_offset_mismatch","upload_offset":\#(currentOffset)}"#.utf8)
      )
    }

    if currentOffset + Int64(req.body.count) > session.totalLength {
      return .simple(status: 413, headers: ["Tus-Resumable": "1.0.0"])
    }

    session.data.append(req.body)
    let newOffset = Int64(session.data.count)
    var headers: [String: String] = [
      "Tus-Resumable": "1.0.0",
      "Upload-Offset": String(newOffset),
    ]
    if newOffset == session.totalLength {
      session.committedItemId = "itm_\(session.id)"
      session.committedETag = "\"etag_\(session.id)\""
      headers["X-Outpost-Item-Id"] = session.committedItemId!
      headers["ETag"] = session.committedETag!
    }
    sessions[uploadId] = session
    return .simple(status: 204, headers: headers)
  }

  private func parseMetadata(_ raw: String) -> [String: String] {
    var out: [String: String] = [:]
    for part in raw.split(separator: ",") {
      let pieces = part.trimmingCharacters(in: .whitespaces).split(separator: " ", maxSplits: 1)
      guard let key = pieces.first else { continue }
      if pieces.count == 2, let decoded = Data(base64Encoded: String(pieces[1])),
         let str = String(data: decoded, encoding: .utf8) {
        out[String(key)] = str
      }
    }
    return out
  }
}

private final class RefreshingTestTokenProvider: StreamingTusTokenProvider, @unchecked Sendable {
  private let lock = NSLock()
  private var currentToken: String
  private let refreshedToken: String?
  private(set) var refreshCalls = 0

  init(initial: String, refreshed: String?) {
    self.currentToken = initial
    self.refreshedToken = refreshed
  }

  func accessToken(forceRefresh: Bool, staleAccessToken: String?) throws -> String? {
    lock.lock()
    defer { lock.unlock() }
    if forceRefresh {
      refreshCalls += 1
      if let refreshedToken {
        currentToken = refreshedToken
        return refreshedToken
      }
      return nil
    }
    return currentToken
  }
}

final class StreamingTusUploaderTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-tus-stream-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  func testMultiChunkStreamingUploadFromDiskSendsMetadataPreconditionsAndLiveProgress() throws {
    let server = try StatefulTusTestServer()
    defer { server.stop() }

    // 100 KiB payload uploaded in 32 KiB chunks -> 4 PATCH chunks (32, 32, 32, 4 KiB).
    let payload = Data((0..<102_400).map { UInt8(($0 * 31) & 0xFF) })
    let srcURL = tempDir.appendingPathComponent("report.pdf")
    try payload.write(to: srcURL)

    // Pause before chunk 3 so we can observe intermediate live Progress cleanly (zero Thread.sleep).
    server.pauseBeforePatchNumber = 3

    let uploader = StreamingTusUploader(
      tokenProvider: StaticTusTokenProvider(token: "tok_initial"),
      sessionFactory: OutpostURLSessionFactory()
    )
    let progress = Progress(totalUnitCount: -1)
    let obsLock = NSLock()
    var observedIntermediate: Int64?

    let resumeQueue = DispatchQueue(label: "test.tus.progress")
    resumeQueue.async {
      XCTAssertEqual(server.patchPausedSem.wait(timeout: .now() + 5.0), .success)
      obsLock.lock()
      observedIntermediate = progress.completedUnitCount
      obsLock.unlock()
      server.resumePausedPatchSem.signal()
    }

    final class URLBox: @unchecked Sendable {
      private let lock = NSLock()
      private var value: URL?
      func set(_ url: URL) { lock.lock(); value = url; lock.unlock() }
      func get() -> URL? { lock.lock(); defer { lock.unlock() }; return value }
    }
    let createdSessionBox = URLBox()
    let result = try uploader.upload(
      StreamingTusUploadRequest(
        instanceUrl: server.baseURLString,
        sourceURL: srcURL,
        fileName: "Quarterly Report.pdf",
        parentId: "fld_docs",
        collision: "replace",
        ifMatch: "\"w-prev-1\"",
        idempotencyKey: "11111111-1111-4111-8111-111111111111",
        chunkSizeBytes: 32_768,
        additionalHeaders: ["X-Outpost-Drive-Protocol": "1"]
      ),
      progress: progress,
      onSessionCreated: { url in createdSessionBox.set(url) }
    )

    XCTAssertEqual(result.itemId, "itm_upl_1")
    XCTAssertEqual(result.etag, "\"etag_upl_1\"")
    XCTAssertEqual(result.bytesUploaded, Int64(payload.count))
    XCTAssertEqual(result.uploadURL, createdSessionBox.get())
    XCTAssertEqual(progress.totalUnitCount, Int64(payload.count))
    XCTAssertEqual(progress.completedUnitCount, Int64(payload.count))

    obsLock.lock()
    let mid = observedIntermediate
    obsLock.unlock()
    XCTAssertNotNil(mid)
    if let mid {
      XCTAssertGreaterThan(mid, 0)
      XCTAssertLessThan(mid, Int64(payload.count))
    }

    server.lock.lock()
    let storedSession = server.sessions["upl_1"]
    let postReq = server.requestLog.first(where: { $0.method == "POST" })
    let patchReqs = server.requestLog.filter { $0.method == "PATCH" }
    server.lock.unlock()

    XCTAssertEqual(storedSession?.data, payload)
    XCTAssertEqual(storedSession?.filename, "Quarterly Report.pdf")
    XCTAssertEqual(storedSession?.parentId, "fld_docs")
    XCTAssertEqual(storedSession?.collision, "replace")
    XCTAssertEqual(storedSession?.ifMatch, "\"w-prev-1\"")
    XCTAssertEqual(storedSession?.idempotencyKey, "11111111-1111-4111-8111-111111111111")
    XCTAssertEqual(postReq?.headers["X-Outpost-Drive-Protocol"], "1")
    XCTAssertEqual(patchReqs.count, 4)
    XCTAssertEqual(patchReqs.map { $0.headers["Upload-Offset"] }, ["0", "32768", "65536", "98304"])
  }

  func testZeroByteFileCompletesViaEmptyPatch() throws {
    let server = try StatefulTusTestServer()
    defer { server.stop() }

    let emptyURL = tempDir.appendingPathComponent("empty.txt")
    try Data().write(to: emptyURL)

    let uploader = StreamingTusUploader(
      tokenProvider: StaticTusTokenProvider(token: "tok_initial")
    )
    let result = try uploader.upload(
      StreamingTusUploadRequest(
        instanceUrl: server.baseURLString,
        sourceURL: emptyURL,
        fileName: "empty.txt"
      )
    )
    XCTAssertEqual(result.itemId, "itm_upl_1")
    XCTAssertEqual(result.bytesUploaded, 0)
    server.lock.lock()
    XCTAssertEqual(server.sessions["upl_1"]?.data, Data())
    server.lock.unlock()
  }

  func testHeadOffsetResumeContinuesFromServerOffsetAndHandlesAlreadyCommittedSession() throws {
    let server = try StatefulTusTestServer()
    defer { server.stop() }

    let payload = Data((0..<90_000).map { UInt8($0 & 0xFF) })
    let srcURL = tempDir.appendingPathComponent("resume.bin")
    try payload.write(to: srcURL)

    // Pre-seed a partially uploaded session at offset 40_000.
    server.lock.lock()
    server.sessions["upl_resume"] = StatefulTusTestServer.Session(
      id: "upl_resume",
      filename: "resume.bin",
      parentId: nil,
      collision: nil,
      ifMatch: nil,
      idempotencyKey: nil,
      totalLength: Int64(payload.count),
      data: Data(payload.prefix(40_000)),
      committedItemId: nil,
      committedETag: nil
    )
    server.lock.unlock()

    let resumeURL = URL(string: "\(server.baseURLString)/api/v1/uploads/upl_resume")!
    let uploader = StreamingTusUploader(tokenProvider: StaticTusTokenProvider(token: "tok_initial"))
    let progress = Progress(totalUnitCount: -1)

    let result = try uploader.upload(
      StreamingTusUploadRequest(
        instanceUrl: server.baseURLString,
        sourceURL: srcURL,
        fileName: "resume.bin",
        chunkSizeBytes: 30_000,
        resumeUploadURL: resumeURL
      ),
      progress: progress
    )

    XCTAssertEqual(result.itemId, "itm_upl_resume")
    XCTAssertEqual(result.bytesUploaded, Int64(payload.count))
    XCTAssertEqual(progress.completedUnitCount, Int64(payload.count))

    server.lock.lock()
    XCTAssertEqual(server.sessions["upl_resume"]?.data, payload)
    let methods = server.requestLog.map(\.method)
    let offsets = server.requestLog.filter { $0.method == "PATCH" }.compactMap { $0.headers["Upload-Offset"] }
    server.lock.unlock()

    XCTAssertEqual(methods, ["HEAD", "PATCH", "PATCH"])
    XCTAssertEqual(offsets, ["40000", "70000"])

    // Calling resume again on the now-committed session completes via HEAD without any PATCH!
    server.lock.lock()
    server.requestLog.removeAll()
    server.lock.unlock()

    let alreadyCommitted = try uploader.upload(
      StreamingTusUploadRequest(
        instanceUrl: server.baseURLString,
        sourceURL: srcURL,
        fileName: "resume.bin",
        resumeUploadURL: resumeURL
      )
    )
    XCTAssertEqual(alreadyCommitted.itemId, "itm_upl_resume")
    XCTAssertEqual(alreadyCommitted.etag, "\"etag_upl_resume\"")
    server.lock.lock()
    XCTAssertEqual(server.requestLog.map(\.method), ["HEAD"])
    server.lock.unlock()
  }

  func testOffsetMismatch409AndExpired404SessionAnd401TokenRefreshAnd412Conflict() throws {
    let server = try StatefulTusTestServer()
    defer { server.stop() }

    let payload = Data(repeating: 0x7A, count: 40_000)
    let srcURL = tempDir.appendingPathComponent("recover.bin")
    try payload.write(to: srcURL)

    // 1. 409 upload_offset_mismatch recovers via HEAD + resumes cleanly.
    server.force409MismatchOnce = true
    let tokenProvider = RefreshingTestTokenProvider(initial: "tok_stale", refreshed: "tok_fresh")
    server.expectedToken = "tok_fresh"

    let uploader = StreamingTusUploader(tokenProvider: tokenProvider)

    // Also pass an expired resumeUploadURL (404) so HEAD -> 404 -> falls back to POST -> 401 -> refresh -> succeeds!
    let expiredURL = URL(string: "\(server.baseURLString)/api/v1/uploads/upl_expired")!
    let res = try uploader.upload(
      StreamingTusUploadRequest(
        instanceUrl: server.baseURLString,
        sourceURL: srcURL,
        fileName: "recover.bin",
        chunkSizeBytes: 20_000,
        resumeUploadURL: expiredURL
      )
    )
    XCTAssertEqual(res.itemId, "itm_upl_1")
    XCTAssertEqual(tokenProvider.refreshCalls, 1)
    server.lock.lock()
    XCTAssertEqual(server.sessions["upl_1"]?.data, payload)
    server.lock.unlock()

    // 2. 412 version_conflict surfaces .versionConflict(currentETag:).
    server.force412OnPostWithETag = "\"w-server-9\""
    XCTAssertThrowsError(
      try uploader.upload(
        StreamingTusUploadRequest(
          instanceUrl: server.baseURLString,
          sourceURL: srcURL,
          fileName: "recover.bin",
          collision: "replace",
          ifMatch: "\"w-old-1\""
        )
      )
    ) { error in
      XCTAssertEqual(error as? StreamingTusUploadError, .versionConflict(currentETag: "\"w-server-9\""))
    }
  }

  func testCustomCATrustAndMidUploadCancellationViaProgress() throws {
    let tls = try EphemeralTLSFixture.generateCAAndLeaf(in: tempDir, prefix: "tus-ca")
    let server = try StatefulTusTestServer(tlsIdentity: tls.leaf.serverIdentity)
    defer { server.stop() }

    let payload = Data((0..<80_000).map { UInt8($0 & 0xFF) })
    let srcURL = tempDir.appendingPathComponent("secure.bin")
    try payload.write(to: srcURL)

    // 1. System-only factory AND wrong-CA factory reject custom-CA tus server with `.tlsError`
    // (never `.cancelled`), and zero HTTP requests reach the server.
    let systemUploader = StreamingTusUploader(
      tokenProvider: StaticTusTokenProvider(token: "tok_initial"),
      sessionFactory: OutpostURLSessionFactory(trustConfiguration: .systemDefault)
    )
    XCTAssertThrowsError(
      try systemUploader.upload(
        StreamingTusUploadRequest(
          instanceUrl: server.baseURLString,
          sourceURL: srcURL,
          fileName: "secure.bin",
          chunkSizeBytes: 32_768
        )
      )
    ) { error in
      guard case StreamingTusUploadError.tlsError = error else {
        XCTFail("Expected StreamingTusUploadError.tlsError for untrusted cert, got \(error)")
        return
      }
    }

    let wrongTLS = try EphemeralTLSFixture.generateCAAndLeaf(in: tempDir, prefix: "tus-wrong-ca")
    let wrongCAConfig = try OutpostTLSTrustConfiguration(pemString: wrongTLS.ca.caPEM)
    let wrongCAUploader = StreamingTusUploader(
      tokenProvider: StaticTusTokenProvider(token: "tok_initial"),
      sessionFactory: OutpostURLSessionFactory(trustConfiguration: wrongCAConfig)
    )
    XCTAssertThrowsError(
      try wrongCAUploader.upload(
        StreamingTusUploadRequest(
          instanceUrl: server.baseURLString,
          sourceURL: srcURL,
          fileName: "secure.bin",
          chunkSizeBytes: 32_768
        )
      )
    ) { error in
      guard case StreamingTusUploadError.tlsError = error else {
        XCTFail("Custom-CA rejection must throw .tlsError (not .cancelled), got \(error)")
        return
      }
    }
    server.lock.lock()
    XCTAssertEqual(server.requestLog.count, 0, "Rejected TLS handshakes must never deliver HTTP requests")
    server.lock.unlock()

    // 2. Pinned custom-CA factory succeeds over HTTPS!
    let customConfig = try OutpostTLSTrustConfiguration(pemString: tls.ca.caPEM)
    let pinnedUploader = StreamingTusUploader(
      tokenProvider: StaticTusTokenProvider(token: "tok_initial"),
      sessionFactory: OutpostURLSessionFactory(trustConfiguration: customConfig)
    )
    let ok = try pinnedUploader.upload(
      StreamingTusUploadRequest(
        instanceUrl: server.baseURLString,
        sourceURL: srcURL,
        fileName: "secure.bin",
        chunkSizeBytes: 32_768
      )
    )
    XCTAssertEqual(ok.itemId, "itm_upl_1")

    // 3. Cancelling Progress mid-PATCH aborts cleanly with .cancelled.
    server.lock.lock()
    server.patchNumber = 0
    server.stallPatchNumber = 2
    server.lock.unlock()

    let cancelProgress = Progress(totalUnitCount: -1)
    DispatchQueue(label: "test.tus.cancel").async {
      XCTAssertEqual(server.patchStalledSem.wait(timeout: .now() + 5.0), .success)
      cancelProgress.cancel()
    }

    XCTAssertThrowsError(
      try pinnedUploader.upload(
        StreamingTusUploadRequest(
          instanceUrl: server.baseURLString,
          sourceURL: srcURL,
          fileName: "cancel-me.bin",
          chunkSizeBytes: 32_768
        ),
        progress: cancelProgress
      )
    ) { error in
      XCTAssertEqual(error as? StreamingTusUploadError, .cancelled)
    }
    XCTAssertTrue(cancelProgress.isCancelled)
  }

  func testForeignOriginLocationHeaderIsRejectedBeforeSendingBytes() throws {
    let evilServer = try LocalHTTPTestServer { req in
      if req.method == "POST" {
        return .simple(
          status: 201,
          headers: [
            "Tus-Resumable": "1.0.0",
            "Location": "https://evil.example.com/api/v1/uploads/steal",
          ]
        )
      }
      return .simple(status: 500)
    }
    defer { evilServer.stop() }

    let srcURL = tempDir.appendingPathComponent("secret.bin")
    try Data("secret".utf8).write(to: srcURL)

    let uploader = StreamingTusUploader(tokenProvider: StaticTusTokenProvider(token: "tok_secret"))
    XCTAssertThrowsError(
      try uploader.upload(
        StreamingTusUploadRequest(
          instanceUrl: evilServer.baseURLString,
          sourceURL: srcURL,
          fileName: "secret.bin"
        )
      )
    ) { error in
      guard case StreamingTusUploadError.invalidUploadLocation = error else {
        XCTFail("Expected invalidUploadLocation, got \(error)")
        return
      }
    }
  }

  func testIdempotencyReplayOmittingUploadOffsetProbesHeadAndCancelSessionSendsDelete() throws {
    let payload = Data((0..<40_000).map { UInt8($0 & 0xFF) })
    let srcURL = tempDir.appendingPathComponent("replayed.bin")
    try payload.write(to: srcURL)

    let lock = NSLock()
    var stored = Data(payload.prefix(16_000))
    var methods: [String] = []

    let server = try LocalHTTPTestServer { req in
      lock.lock()
      methods.append(req.method)
      lock.unlock()

      if req.method == "POST" && req.target == "/api/v1/uploads" {
        // Matches drive_tus.go replay response: 201 + Location without Upload-Offset.
        return .simple(
          status: 201,
          headers: [
            "Tus-Resumable": "1.0.0",
            "Location": "/api/v1/uploads/upl_replayed",
          ]
        )
      }
      if req.method == "HEAD" && req.target == "/api/v1/uploads/upl_replayed" {
        lock.lock()
        let cur = stored.count
        lock.unlock()
        return .simple(
          status: 200,
          headers: [
            "Tus-Resumable": "1.0.0",
            "Upload-Offset": String(cur),
            "Upload-Length": String(payload.count),
          ]
        )
      }
      if req.method == "PATCH" && req.target == "/api/v1/uploads/upl_replayed" {
        lock.lock()
        stored.append(req.body)
        let cur = stored.count
        lock.unlock()
        var headers = ["Tus-Resumable": "1.0.0", "Upload-Offset": String(cur)]
        if cur == payload.count {
          headers["X-Outpost-Item-Id"] = "itm_replayed"
          headers["ETag"] = "\"etag_replayed\""
        }
        return .simple(status: 204, headers: headers)
      }
      if req.method == "DELETE" && req.target == "/api/v1/uploads/upl_replayed" {
        return .simple(status: 204, headers: ["Tus-Resumable": "1.0.0"])
      }
      return .simple(status: 404)
    }
    defer { server.stop() }

    let uploader = StreamingTusUploader(tokenProvider: StaticTusTokenProvider(token: "tok_ok"))
    let result = try uploader.upload(
      StreamingTusUploadRequest(
        instanceUrl: server.baseURLString,
        sourceURL: srcURL,
        fileName: "replayed.bin",
        idempotencyKey: "22222222-2222-4222-8222-222222222222",
        chunkSizeBytes: 16_000
      )
    )
    XCTAssertEqual(result.itemId, "itm_replayed")
    XCTAssertEqual(result.etag, "\"etag_replayed\"")
    lock.lock()
    XCTAssertEqual(stored, payload)
    XCTAssertEqual(methods, ["POST", "HEAD", "PATCH", "PATCH"])
    lock.unlock()

    try uploader.cancelUploadSession(uploadURL: result.uploadURL, instanceUrl: server.baseURLString)
    lock.lock()
    XCTAssertEqual(methods.last, "DELETE")
    lock.unlock()
  }

  func testIdempotencyReplayOfDeletedSessionRotatesKeyOnceAndCompletes() throws {
    let payload = Data("recovered-after-deleted-replay".utf8)
    let srcURL = tempDir.appendingPathComponent("deleted-replay.bin")
    try payload.write(to: srcURL)

    let lock = NSLock()
    var seenKeys: [String] = []
    var received = Data()

    let server = try LocalHTTPTestServer { req in
      if req.method == "POST" && req.target == "/api/v1/uploads" {
        let key = req.header("Idempotency-Key") ?? ""
        lock.lock()
        seenKeys.append(key)
        let isFirstKey = seenKeys.count == 1
        lock.unlock()
        if isFirstKey {
          // Simulate replaying a deleted session (omits Upload-Offset -> client probes HEAD -> 404).
          return .simple(
            status: 201,
            headers: ["Tus-Resumable": "1.0.0", "Location": "/api/v1/uploads/upl_dead"]
          )
        }
        return .simple(
          status: 201,
          headers: [
            "Tus-Resumable": "1.0.0",
            "Location": "/api/v1/uploads/upl_live",
            "Upload-Offset": "0",
          ]
        )
      }
      if req.method == "HEAD" && req.target == "/api/v1/uploads/upl_dead" {
        return .simple(status: 404, headers: ["Tus-Resumable": "1.0.0"])
      }
      if req.method == "PATCH" && req.target == "/api/v1/uploads/upl_live" {
        lock.lock()
        received.append(req.body)
        let cur = received.count
        lock.unlock()
        return .simple(
          status: 204,
          headers: [
            "Tus-Resumable": "1.0.0",
            "Upload-Offset": String(cur),
            "X-Outpost-Item-Id": "itm_live",
            "ETag": "\"etag_live\"",
          ]
        )
      }
      return .simple(status: 404)
    }
    defer { server.stop() }

    let uploader = StreamingTusUploader(tokenProvider: StaticTusTokenProvider(token: "tok_ok"))
    let res = try uploader.upload(
      StreamingTusUploadRequest(
        instanceUrl: server.baseURLString,
        sourceURL: srcURL,
        fileName: "deleted-replay.bin",
        idempotencyKey: "44444444-4444-4444-8444-444444444444"
      )
    )
    XCTAssertEqual(res.itemId, "itm_live")
    lock.lock()
    XCTAssertEqual(seenKeys.count, 2)
    XCTAssertNotEqual(seenKeys[0], seenKeys[1], "Expired replay must rotate Idempotency-Key")
    XCTAssertEqual(received, payload)
    lock.unlock()
  }

  func testSourceFileModifiedMidUploadAbortsWithSourceFileChanged() throws {
    let server = try StatefulTusTestServer()
    defer { server.stop() }

    let payload = Data(repeating: 0x11, count: 65_536)
    let srcURL = tempDir.appendingPathComponent("mutated.bin")
    try payload.write(to: srcURL)

    // Pause right before chunk 2, overwrite the file on disk, then resume -> must abort!
    server.pauseBeforePatchNumber = 2
    let uploader = StreamingTusUploader(tokenProvider: StaticTusTokenProvider(token: "tok_initial"))

    DispatchQueue(label: "test.tus.mutate").async {
      XCTAssertEqual(server.patchPausedSem.wait(timeout: .now() + 5.0), .success)
      try? Data(repeating: 0x22, count: 65_536).write(to: srcURL, options: .atomic)
      server.resumePausedPatchSem.signal()
    }

    XCTAssertThrowsError(
      try uploader.upload(
        StreamingTusUploadRequest(
          instanceUrl: server.baseURLString,
          sourceURL: srcURL,
          fileName: "mutated.bin",
          chunkSizeBytes: 16_384
        )
      )
    ) { error in
      guard case StreamingTusUploadError.sourceFileChanged = error else {
        XCTFail("Expected StreamingTusUploadError.sourceFileChanged, got \(error)")
        return
      }
    }
  }

  func testCrossOriginRedirectIsRefusedWithoutLeakingToken() throws {
    let server = try LocalHTTPTestServer { _ in
      .simple(
        status: 307,
        headers: ["Location": "https://evil.example.com/steal-token"]
      )
    }
    defer { server.stop() }

    let srcURL = tempDir.appendingPathComponent("redir.bin")
    try Data("abc".utf8).write(to: srcURL)

    let uploader = StreamingTusUploader(tokenProvider: StaticTusTokenProvider(token: "tok_secret"))
    XCTAssertThrowsError(
      try uploader.upload(
        StreamingTusUploadRequest(
          instanceUrl: server.baseURLString,
          sourceURL: srcURL,
          fileName: "redir.bin"
        )
      )
    ) { error in
      guard case StreamingTusUploadError.invalidUploadLocation(let loc) = error else {
        XCTFail("Expected invalidUploadLocation on cross-origin redirect, got \(error)")
        return
      }
      XCTAssertEqual(loc, "https://evil.example.com/steal-token")
    }
  }

  func testSingleLargeChunkForwardsLiveIntermediateDidSendBodyDataProgress() throws {
    // 6 MiB uploaded in ONE single PATCH chunk (8 MiB chunk size) to a slow-reading TCP
    // listener forces deterministic TCP backpressure and proves `didSendBodyData` fires
    // live intermediate byte counts strictly between 0 and totalSize BEFORE the chunk finishes!
    let totalSize = 6 * 1024 * 1024
    let payload = Data((0..<totalSize).map { UInt8($0 & 0xFF) })
    let srcURL = tempDir.appendingPathComponent("single-chunk-6m.bin")
    try payload.write(to: srcURL)

    let allowPatchDrain = DispatchSemaphore(value: 0)
    let bodyLock = NSLock()
    var receivedPatchBody = Data()

    let tcpParams = NWParameters(tls: nil, tcp: NWProtocolTCP.Options())
    tcpParams.allowLocalEndpointReuse = true
    tcpParams.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
    let listener = try NWListener(using: tcpParams)
    let q = DispatchQueue(label: "test.tus.backpressure", attributes: .concurrent)
    let readySem = DispatchSemaphore(value: 0)
    var resolvedPort: UInt16 = 0
    listener.stateUpdateHandler = { state in
      if case .ready = state {
        resolvedPort = listener.port?.rawValue ?? 0
        readySem.signal()
      }
    }
    listener.newConnectionHandler = { conn in
      conn.start(queue: q)
      let delim = Data("\r\n\r\n".utf8)
      func readLoop(_ acc: Data, hEnd: Data.Index?, method: String, expLen: Int, paused: Bool) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, isComplete, error in
          var next = acc
          if let data, !data.isEmpty { next.append(data) }
          var headerEnd = hEnd
          var reqMethod = method
          var contentLen = expLen
          if headerEnd == nil, let range = next.range(of: delim) {
            headerEnd = range.upperBound
            if let head = String(data: next[..<range.lowerBound], encoding: .utf8) {
              let lines = head.components(separatedBy: "\r\n")
              reqMethod = String(lines.first?.split(separator: " ").first ?? "")
              for line in lines.dropFirst() where line.lowercased().hasPrefix("content-length:") {
                contentLen = Int(line.split(separator: ":").last?.trimmingCharacters(in: .whitespaces) ?? "") ?? 0
              }
            }
          }
          if let headerEnd {
            let bodyCount = next.distance(from: headerEnd, to: next.endIndex)
            if reqMethod == "POST" {
              let resp = "HTTP/1.1 201 Created\r\nTus-Resumable: 1.0.0\r\nLocation: /api/v1/uploads/bp1\r\nUpload-Offset: 0\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
              conn.send(content: Data(resp.utf8), isComplete: true, completion: .contentProcessed { _ in conn.cancel() })
              return
            }
            if reqMethod == "PATCH" {
              if bodyCount >= contentLen {
                bodyLock.lock()
                receivedPatchBody = Data(next[headerEnd..<next.index(headerEnd, offsetBy: contentLen)])
                bodyLock.unlock()
                let resp = "HTTP/1.1 204 No Content\r\nTus-Resumable: 1.0.0\r\nUpload-Offset: \(contentLen)\r\nX-Outpost-Item-Id: itm_bp1\r\nETag: \"etag_bp1\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                conn.send(content: Data(resp.utf8), isComplete: true, completion: .contentProcessed { _ in conn.cancel() })
                return
              }
              if !paused && bodyCount >= 65_536 {
                _ = allowPatchDrain.wait(timeout: .now() + 10.0)
                readLoop(next, hEnd: headerEnd, method: reqMethod, expLen: contentLen, paused: true)
                return
              }
            }
          }
          if isComplete || error != nil {
            conn.cancel()
            return
          }
          readLoop(next, hEnd: headerEnd, method: reqMethod, expLen: contentLen, paused: paused)
        }
      }
      readLoop(Data(), hEnd: nil, method: "", expLen: 0, paused: false)
    }
    listener.start(queue: q)
    defer {
      allowPatchDrain.signal()
      listener.cancel()
    }
    XCTAssertEqual(readySem.wait(timeout: .now() + 5.0), .success)

    let uploader = StreamingTusUploader(tokenProvider: StaticTusTokenProvider(token: "tok_initial"))
    let progress = Progress(totalUnitCount: -1)
    let obsLock = NSLock()
    var intermediates: [Int64] = []
    var released = false
    let observation = progress.observe(\.completedUnitCount, options: [.new]) { prog, _ in
      let v = prog.completedUnitCount
      if v > 0 && v < Int64(totalSize) {
        obsLock.lock()
        intermediates.append(v)
        let shouldRelease = !released
        released = true
        obsLock.unlock()
        if shouldRelease {
          allowPatchDrain.signal()
        }
      }
    }
    defer { observation.invalidate() }

    let res = try uploader.upload(
      StreamingTusUploadRequest(
        instanceUrl: "http://127.0.0.1:\(resolvedPort)",
        sourceURL: srcURL,
        fileName: "single-chunk-6m.bin",
        chunkSizeBytes: 8 * 1024 * 1024
      ),
      progress: progress
    )
    XCTAssertEqual(res.itemId, "itm_bp1")
    XCTAssertEqual(progress.completedUnitCount, Int64(totalSize))
    obsLock.lock()
    let seenMid = intermediates
    obsLock.unlock()
    XCTAssertFalse(seenMid.isEmpty, "Expected live intermediate didSendBodyData progress within a single 6 MiB PATCH chunk")
    bodyLock.lock()
    XCTAssertEqual(receivedPatchBody, payload)
    bodyLock.unlock()
  }
}
