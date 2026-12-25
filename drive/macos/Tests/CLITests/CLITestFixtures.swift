import FileProvider
import Foundation
import Network
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest
@testable import OutpostDriveCLICore

// MARK: - Shared Test Doubles for CLITests (Zero Thread.sleep)

final class CLITestCredentialStorage: CredentialStorage, @unchecked Sendable {
  private let lock = NSLock()
  var record: AuthCredentialRecord?
  var readOverride: CredentialReadResult?

  func read() -> CredentialReadResult {
    lock.withLock {
      if let readOverride { return readOverride }
      if let record { return .ok(record) }
      return .empty
    }
  }

  func save(_ record: AuthCredentialRecord) throws {
    guard record.isValid else { throw AuthStoreError.invalidRecord }
    lock.withLock { self.record = record }
  }

  func clear() throws {
    lock.withLock { self.record = nil }
  }
}

final class CLITestDomainClient: FileProviderDomainManagerClient, @unchecked Sendable {
  private let lock = NSLock()
  var registeredDomains: [DriveDomainSummary] = []
  var mountpointURL: URL
  var pendingHintCount: Int = 0
  var removeReturnURL: URL?
  var signaledContainers: [String] = []
  var waitForStabilizationCount: Int = 0
  var removeModes: [DriveDomainRemovalMode] = []
  var addedDomains: [DriveDomainSummary] = []
  var userVisibleURLError: Error?
  var addDomainError: Error?

  init(mountpointURL: URL) {
    self.mountpointURL = mountpointURL
  }

  func domains() async throws -> [DriveDomainSummary] {
    lock.withLock { registeredDomains }
  }

  func addDomain(_ domain: NSFileProviderDomain) async throws {
    if let err = lock.withLock({ addDomainError }) {
      throw err
    }
    let summary = DriveDomainSummary(
      identifier: domain.identifier.rawValue,
      displayName: domain.displayName,
      supportsSyncingTrash: domain.supportsSyncingTrash,
      userEnabled: true,
      isDisconnected: false,
      isHidden: false
    )
    lock.withLock {
      registeredDomains.removeAll { $0.identifier == summary.identifier }
      registeredDomains.append(summary)
      addedDomains.append(summary)
    }
  }

  func disconnect(
    domain: NSFileProviderDomain,
    reason: String,
    options: NSFileProviderManager.DisconnectionOptions
  ) async throws {
    lock.withLock {
      registeredDomains = registeredDomains.map {
        $0.identifier == domain.identifier.rawValue
          ? DriveDomainSummary(
              identifier: $0.identifier,
              displayName: $0.displayName,
              supportsSyncingTrash: domain.supportsSyncingTrash,
              userEnabled: $0.userEnabled,
              isDisconnected: true,
              isHidden: $0.isHidden
            )
          : $0
      }
    }
  }

  func reconnect(domain: NSFileProviderDomain) async throws {
    lock.withLock {
      registeredDomains = registeredDomains.map {
        $0.identifier == domain.identifier.rawValue
          ? DriveDomainSummary(
              identifier: $0.identifier,
              displayName: $0.displayName,
              supportsSyncingTrash: domain.supportsSyncingTrash,
              userEnabled: $0.userEnabled,
              isDisconnected: false,
              isHidden: $0.isHidden
            )
          : $0
      }
    }
  }

  func remove(domain: NSFileProviderDomain, mode: DriveDomainRemovalMode) async throws -> URL? {
    lock.withLock {
      removeModes.append(mode)
      registeredDomains.removeAll { $0.identifier == domain.identifier.rawValue }
      guard mode == .preserveDirtyUserData else { return nil }
      let ret = removeReturnURL
      removeReturnURL = nil
      return ret
    }
  }

  func waitForStabilization(domain: NSFileProviderDomain) async throws {
    lock.withLock { waitForStabilizationCount += 1 }
  }

  func userVisibleURL(
    for itemIdentifier: NSFileProviderItemIdentifier,
    domain: NSFileProviderDomain
  ) async throws -> URL {
    if let err = lock.withLock({ userVisibleURLError }) {
      throw err
    }
    return lock.withLock { mountpointURL }
  }

  func signalEnumerator(
    for containerItemIdentifier: NSFileProviderItemIdentifier,
    domain: NSFileProviderDomain
  ) async throws {
    lock.withLock { signaledContainers.append(containerItemIdentifier.rawValue) }
  }

  func signalErrorResolved(_ error: Error, domain: NSFileProviderDomain) async throws {}

  func pendingItemsHintCount(domain: NSFileProviderDomain) async throws -> Int {
    lock.withLock { pendingHintCount }
  }
}

final class CLITestMaterializedClient: FileProviderMaterializedAndEvictionClient, @unchecked Sendable {
  private let lock = NSLock()
  var materializedItems: [MaterializedItemSummary] = []
  var pendingResult = PendingItemsEnumerationResult()
  var uploadProgress: Progress?
  var downloadProgress: Progress?
  var evictedIds: [String] = []
  var evictErrorById: [String: Error] = [:]

  func enumerateMaterializedItems(domain: NSFileProviderDomain) async throws -> [MaterializedItemSummary] {
    lock.withLock { materializedItems }
  }

  func enumeratePendingItems(domain: NSFileProviderDomain) async throws -> PendingItemsEnumerationResult {
    lock.withLock { pendingResult }
  }

  func globalProgress(for kind: Progress.FileOperationKind, domain: NSFileProviderDomain) throws -> Progress? {
    lock.withLock { kind == .uploading ? uploadProgress : downloadProgress }
  }

  func evictItem(identifier: NSFileProviderItemIdentifier, domain: NSFileProviderDomain) async throws {
    try lock.withLock {
      if let err = evictErrorById[identifier.rawValue] {
        throw err
      }
      evictedIds.append(identifier.rawValue)
      materializedItems.removeAll { $0.itemIdentifier == identifier.rawValue }
    }
  }
}

final class CLITestXPCClient: DriveExtensionXPCClient, @unchecked Sendable {
  private let lock = NSLock()
  var pingResponse = XPCExtensionPingResponse(
    ok: true,
    extensionBundleId: "com.tumbleweedlabs.outpost.drive.file-provider",
    domainIdentifier: "com.tumbleweedlabs.outpost.drive.domain",
    supportsSyncingTrash: false,
    isPaused: false,
    appGroupReadable: true,
    pendingShareLinkHandoffs: 0
  )
  var diagnosticsResponse = XPCExtensionDiagnosticsResponse(
    ok: true,
    appGroupOk: true,
    keychainOk: true,
    supportsSyncingTrash: false,
    lastError: nil
  )
  var notifyCount = 0

  func ping() async throws -> XPCExtensionPingResponse {
    lock.withLock { pingResponse }
  }

  func notifyControlStateChanged() async throws -> XPCSimpleAck {
    lock.withLock { notifyCount += 1 }
    return XPCSimpleAck(ok: true)
  }

  func fetchDiagnostics() async throws -> XPCExtensionDiagnosticsResponse {
    lock.withLock { diagnosticsResponse }
  }

  func triggerRevocationCheck(reason: String) async throws -> XPCSimpleAck {
    XPCSimpleAck(ok: true, message: reason)
  }
}

final class CLITestStandardIO: CLIStandardIO, @unchecked Sendable {
  private let lock = NSLock()
  private var stdoutBuffer = ""
  private var stderrBuffer = ""
  private var stdinLines: [String]
  private let tty: Bool
  var onStdoutLine: (@Sendable (String) -> Void)?

  init(stdinLines: [String] = [], isTTY: Bool = false) {
    self.stdinLines = stdinLines
    self.tty = isTTY
  }

  var isStdinTTY: Bool { tty }

  func writeStdout(_ text: String) {
    let cb = lock.withLock { () -> (@Sendable (String) -> Void)? in
      stdoutBuffer += text
      return onStdoutLine
    }
    cb?(text)
  }

  func writeStderr(_ text: String) {
    lock.withLock { stderrBuffer += text }
  }

  func readLine() -> String? {
    lock.withLock {
      guard !stdinLines.isEmpty else { return nil }
      return stdinLines.removeFirst()
    }
  }

  func readSecret(prompt: String, forceStdin: Bool) throws -> String {
    if !forceStdin && tty {
      writeStderr(prompt)
    }
    guard let line = readLine() else {
      throw OutpostDriveCLIError.invalidArgument("secret input must not be empty")
    }
    let trimmed = line.trimmingCharacters(in: CharacterSet(charactersIn: "\r\n"))
    guard !trimmed.isEmpty else {
      throw OutpostDriveCLIError.invalidArgument("secret input must not be empty")
    }
    return trimmed
  }

  var stdout: String { lock.withLock { stdoutBuffer } }
  var stderr: String { lock.withLock { stderrBuffer } }

  func reset() {
    lock.withLock {
      stdoutBuffer = ""
      stderrBuffer = ""
    }
  }
}

final class CLITestURLOpener: DriveURLOpening, @unchecked Sendable {
  private let lock = NSLock()
  var openedURLs: [URL] = []
  var shouldSucceed = true

  @discardableResult
  func open(_ url: URL) -> Bool {
    lock.withLock {
      openedURLs.append(url)
      return shouldSucceed
    }
  }
}

final class CLITestPasteboard: DrivePasteboardWriting, @unchecked Sendable {
  private let lock = NSLock()
  var copiedStrings: [String] = []
  var shouldSucceed = true

  @discardableResult
  func copyString(_ value: String) -> Bool {
    lock.withLock {
      copiedStrings.append(value)
      return shouldSucceed
    }
  }
}

final class CLITestFileOpener: CLIFileOpening, @unchecked Sendable {
  private let lock = NSLock()
  var openedPaths: [String] = []

  func openLocalFile(at url: URL) throws {
    guard FileManager.default.fileExists(atPath: url.path) else {
      throw OutpostDriveCLIError.notFound("file does not exist on disk: \(url.path)")
    }
    lock.withLock { openedPaths.append(url.path) }
  }
}

// MARK: - Loopback HTTP Test Server for CLITests

struct CLITestHTTPRequest: Sendable {
  let method: String
  let target: String
  let path: String
  let queryItems: [String: String]
  let headers: [String: String]
  let body: Data

  func formFields() -> [String: String] {
    guard let raw = String(data: body, encoding: .utf8) else { return [:] }
    var out: [String: String] = [:]
    for pair in raw.split(separator: "&") {
      let parts = pair.split(separator: "=", maxSplits: 1)
      let key = String(parts[0]).replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? String(parts[0])
      let val = parts.count > 1
        ? (String(parts[1]).replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? String(parts[1]))
        : ""
      out[key] = val
    }
    return out
  }

  func jsonObject() -> [String: Any]? {
    (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
  }
}

struct CLITestHTTPResponse: Sendable {
  let status: Int
  let headers: [String: String]
  let body: Data

  static func json(status: Int = 200, object: Any, headers: [String: String] = [:]) -> CLITestHTTPResponse {
    let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
    var h = headers
    h["Content-Type"] = "application/json"
    return CLITestHTTPResponse(status: status, headers: h, body: data)
  }

  static func empty(status: Int = 204) -> CLITestHTTPResponse {
    CLITestHTTPResponse(status: status, headers: [:], body: Data())
  }
}

final class CLITestHTTPServer: @unchecked Sendable {
  private let listener: NWListener
  private let queue = DispatchQueue(label: "com.tumbleweedlabs.outpost.cli-test-http", attributes: .concurrent)
  private let handler: @Sendable (CLITestHTTPRequest) -> CLITestHTTPResponse
  public let port: UInt16
  public var baseURLString: String { "http://127.0.0.1:\(port)" }

  init(handler: @escaping @Sendable (CLITestHTTPRequest) -> CLITestHTTPResponse) throws {
    self.handler = handler
    let params = NWParameters.tcp
    params.allowLocalEndpointReuse = true
    params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
    let localListener = try NWListener(using: params)
    self.listener = localListener

    let ready = DispatchSemaphore(value: 0)
    final class Box: @unchecked Sendable { var port: UInt16 = 0; var err: Error? }
    let box = Box()

    localListener.stateUpdateHandler = { state in
      switch state {
      case .ready:
        box.port = localListener.port?.rawValue ?? 0
        ready.signal()
      case .failed(let e):
        box.err = e
        ready.signal()
      default:
        break
      }
    }
    let serverHandler = handler
    let serverQueue = queue
    localListener.newConnectionHandler = { conn in
      Self.handleConnection(conn, queue: serverQueue, handler: serverHandler)
    }
    localListener.start(queue: queue)
    ready.wait()
    if let err = box.err { throw err }
    self.port = box.port
  }

  func stop() {
    listener.cancel()
  }

  private static func handleConnection(
    _ conn: NWConnection,
    queue: DispatchQueue,
    handler: @escaping @Sendable (CLITestHTTPRequest) -> CLITestHTTPResponse
  ) {
    conn.start(queue: queue)
    readRequest(on: conn, buffer: Data(), queue: queue, handler: handler)
  }

  private static func readRequest(
    on conn: NWConnection,
    buffer: Data,
    queue: DispatchQueue,
    handler: @escaping @Sendable (CLITestHTTPRequest) -> CLITestHTTPResponse
  ) {
    conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, isComplete, _ in
      var acc = buffer
      if let data { acc.append(data) }
      let sep = Data("\r\n\r\n".utf8)
      if let range = acc.range(of: sep) {
        let headData = acc[..<range.lowerBound]
        let bodyStart = range.upperBound
        let headStr = String(data: headData, encoding: .utf8) ?? ""
        let lines = headStr.components(separatedBy: "\r\n")
        var headers: [String: String] = [:]
        var contentLength = 0
        for line in lines.dropFirst() {
          if let colon = line.firstIndex(of: ":") {
            let k = String(line[..<colon]).trimmingCharacters(in: .whitespaces).lowercased()
            let v = String(line[line.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
            headers[k] = v
            if k == "content-length", let n = Int(v) { contentLength = n }
          }
        }
        let availableBody = acc.count - bodyStart
        if availableBody >= contentLength || isComplete {
          let body = Data(acc[bodyStart..<min(acc.count, bodyStart + contentLength)])
          let reqLine = (lines.first ?? "GET / HTTP/1.1").split(separator: " ")
          let method = reqLine.count > 0 ? String(reqLine[0]) : "GET"
          let target = reqLine.count > 1 ? String(reqLine[1]) : "/"
          let comps = URLComponents(string: "http://localhost\(target)")
          var queryMap: [String: String] = [:]
          for item in comps?.queryItems ?? [] {
            queryMap[item.name] = item.value ?? ""
          }
          let req = CLITestHTTPRequest(
            method: method,
            target: target,
            path: comps?.path ?? target,
            queryItems: queryMap,
            headers: headers,
            body: body
          )
          let resp = handler(req)
          var head = "HTTP/1.1 \(resp.status) OK\r\nContent-Length: \(resp.body.count)\r\nConnection: close\r\n"
          for (k, v) in resp.headers {
            head += "\(k): \(v)\r\n"
          }
          head += "\r\n"
          var rawResp = Data(head.utf8)
          rawResp.append(resp.body)
          conn.send(content: rawResp, isComplete: true, completion: .contentProcessed { _ in
            conn.cancel()
          })
          return
        }
      }
      if !isComplete {
        Self.readRequest(on: conn, buffer: acc, queue: queue, handler: handler)
      } else {
        conn.cancel()
      }
    }
  }
}

// MARK: - Complete Service Harness Builder

struct CLITestHarness {
  let tempDir: URL
  let mountpointURL: URL
  let layout: OutpostDriveAppGroupLayout
  let credStorage: CLITestCredentialStorage
  let authStore: OutpostAuthStoreCore
  let domainClient: CLITestDomainClient
  let materializedClient: CLITestMaterializedClient
  let xpcClient: CLITestXPCClient
  let urlOpener: CLITestURLOpener
  let pasteboard: CLITestPasteboard
  let fileOpener: CLITestFileOpener
  let io: CLITestStandardIO
  let services: OutpostDriveCLIServices

  static func make(
    signedIn: Bool = true,
    instanceUrl: String = "https://cloud.example.test",
    userId: String = "usr_alice",
    stdinLines: [String] = [],
    isTTY: Bool = false,
    cwd: String? = nil,
    now: Date = Date(timeIntervalSince1970: 1_767_225_600)
  ) async throws -> CLITestHarness {
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-cli-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)

    let mountpointURL = tempDir.appendingPathComponent("Library/CloudStorage/OutpostDrive-OutpostDrive", isDirectory: true)
    try FileManager.default.createDirectory(at: mountpointURL, withIntermediateDirectories: true)

    let containerURL = tempDir.appendingPathComponent("GroupContainer", isDirectory: true)
    try FileManager.default.createDirectory(at: containerURL, withIntermediateDirectories: true)

    let layout = OutpostDriveAppGroupLayout(containerURL: containerURL)
    let credStorage = CLITestCredentialStorage()
    let customCAStore = OutpostDriveCustomCAStore(layout: layout)
    let authStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: layout.authStoreDirectoryURL),
      credentialStorage: credStorage,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: layout.authStoreDirectoryURL),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: tempDir.appendingPathComponent("install-marker", isDirectory: true)),
      sharedMetadataStorage: FileSharedMetadataStorage(
        directoryURL: layout.containerURL.appendingPathComponent("shared-meta", isDirectory: true),
        shareHandoffDirectoryURL: layout.containerURL.appendingPathComponent("share-handoff", isDirectory: true)
      ),
      pendingRevocationStorage: FilePendingRevocationMarkerStorage(directoryURL: layout.authStoreDirectoryURL),
      appGroupDirectoryURL: layout.authStoreDirectoryURL,
      clock: { now }
    )

    let config = OutpostDriveMacConfig()
    let domainClient = CLITestDomainClient(mountpointURL: mountpointURL)
    let domainController = DriveDomainLifecycleController(config: config, client: domainClient)
    let materializedClient = CLITestMaterializedClient()
    let xpcClient = CLITestXPCClient()
    let urlOpener = CLITestURLOpener()
    let pasteboard = CLITestPasteboard()
    let fileOpener = CLITestFileOpener()
    let io = CLITestStandardIO(stdinLines: stdinLines, isTTY: isTTY)

    if signedIn {
      let creds = AuthCredentialRecord(
        instanceUrl: instanceUrl,
        clientId: OutpostClientProfile.drive.clientId,
        familyId: "fam_test_1",
        refreshToken: "ref_test_secret",
        accessToken: "acc_test_secret",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(now.addingTimeInterval(3600))
      )
      try authStore.saveCredentials(creds, userId: userId)
      _ = try await domainController.registerDomain()
    }

    let services = OutpostDriveCLIServices.makeForTesting(
      config: config,
      layout: layout,
      authStore: authStore,
      customCAStore: customCAStore,
      domainController: domainController,
      materializedClient: materializedClient,
      xpcClient: xpcClient,
      urlOpener: urlOpener,
      pasteboard: pasteboard,
      fileOpener: fileOpener,
      io: io,
      currentDirectoryProvider: { cwd ?? tempDir.path },
      homeDirectoryURL: tempDir,
      appVersion: "0.2.0",
      clock: { now }
    )

    return CLITestHarness(
      tempDir: tempDir,
      mountpointURL: mountpointURL,
      layout: layout,
      credStorage: credStorage,
      authStore: authStore,
      domainClient: domainClient,
      materializedClient: materializedClient,
      xpcClient: xpcClient,
      urlOpener: urlOpener,
      pasteboard: pasteboard,
      fileOpener: fileOpener,
      io: io,
      services: services
    )
  }

  func cleanup() {
    try? FileManager.default.removeItem(at: tempDir)
  }

  func decodeStdoutJSON<T: Decodable>(_ type: T.Type) throws -> T {
    let data = Data(io.stdout.utf8)
    return try JSONDecoder().decode(type, from: data)
  }

  func decodeStderrError() throws -> OutpostDriveCLIErrorEnvelope {
    let data = Data(io.stderr.utf8)
    return try JSONDecoder().decode(OutpostDriveCLIErrorEnvelope.self, from: data)
  }
}
