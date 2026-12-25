import CryptoKit
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest
@testable import OutpostDriveCLICore

/// Custom CLIStandardIO that dynamically intercepts the OAuth authorization URL printed
/// during `login --no-browser --callback-url-stdin` and synthesizes the matching callback URL.
private final class OAuthCallbackStdinIO: CLIStandardIO, @unchecked Sendable {
  private let lock = NSLock()
  private var stdoutBuf = ""
  private var stderrBuf = ""
  private var callbackURL: String?
  private let serverBaseURL: String

  init(serverBaseURL: String) {
    self.serverBaseURL = serverBaseURL
  }

  var isStdinTTY: Bool { false }
  var stdout: String { lock.withLock { stdoutBuf } }
  var stderr: String { lock.withLock { stderrBuf } }

  func writeStdout(_ text: String) {
    lock.withLock {
      stdoutBuf += text
      captureCallbackIfPresent(from: text)
    }
  }

  func writeStderr(_ text: String) {
    lock.withLock {
      stderrBuf += text
      captureCallbackIfPresent(from: text)
    }
  }

  func readLine() -> String? {
    lock.withLock { callbackURL }
  }

  func readSecret(prompt: String, forceStdin: Bool) throws -> String {
    guard let line = readLine(), !line.isEmpty else {
      throw OutpostDriveCLIError.invalidArgument("missing callback URL")
    }
    return line
  }

  private func captureCallbackIfPresent(from text: String) {
    for token in text.split(whereSeparator: \.isWhitespace) {
      let raw = String(token)
      guard raw.hasPrefix("http"),
            let comps = URLComponents(string: raw),
            let items = comps.queryItems,
            let state = items.first(where: { $0.name == "state" })?.value,
            let redirectURI = items.first(where: { $0.name == "redirect_uri" })?.value else {
        continue
      }
      var cb = URLComponents(string: redirectURI)!
      cb.queryItems = [
        URLQueryItem(name: "code", value: "auth_code_cli_1"),
        URLQueryItem(name: "state", value: state),
        URLQueryItem(name: "iss", value: serverBaseURL),
      ]
      callbackURL = cb.url?.absoluteString
    }
  }
}

final class CLIAuthAndLogoutTests: XCTestCase {
  /// Regression test for #1357: `login --no-browser` on an interactive TTY must return
  /// immediately once the RFC 8252 loopback callback succeeds, without blocking on `readLine()`.
  func testLoginNoBrowserOnInteractiveTTYDoesNotDeadlockOnBlockingStdin() async throws {
    final class BlockingTTYIO: CLIStandardIO, @unchecked Sendable {
      private let lock = NSLock()
      private let readBlocker = DispatchSemaphore(value: 0)
      private let readEntered = DispatchSemaphore(value: 0)
      private var stdoutBuf = ""
      private var stderrBuf = ""
      private let onAuthorizeURL: @Sendable (URL) -> Void
      private var triggered = false
      private var readLineBlocked = false

      init(onAuthorizeURL: @escaping @Sendable (URL) -> Void) {
        self.onAuthorizeURL = onAuthorizeURL
      }

      var isStdinTTY: Bool { true }
      var isStillBlockedInReadLine: Bool { lock.withLock { readLineBlocked } }
      var stdout: String { lock.withLock { stdoutBuf } }
      var stderr: String { lock.withLock { stderrBuf } }

      func writeStdout(_ text: String) {
        lock.withLock { stdoutBuf += text }
        inspect(text)
      }

      func writeStderr(_ text: String) {
        lock.withLock { stderrBuf += text }
        inspect(text)
      }

      func readLine() -> String? {
        lock.withLock { readLineBlocked = true }
        readEntered.signal()
        _ = readBlocker.wait(timeout: .now() + 30.0)
        lock.withLock { readLineBlocked = false }
        return nil
      }

      func waitUntilReadLineEntered() {
        _ = readEntered.wait(timeout: .now() + 10.0)
      }

      func readSecret(prompt: String, forceStdin: Bool) throws -> String { "" }

      func unblockReadLine() {
        readBlocker.signal()
      }

      private func inspect(_ text: String) {
        for token in text.split(whereSeparator: \.isWhitespace) {
          let raw = String(token)
          guard raw.hasPrefix("http"), let url = URL(string: raw),
                URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.contains(where: { $0.name == "redirect_uri" }) == true else {
            continue
          }
          let shouldFire = lock.withLock { () -> Bool in
            if triggered { return false }
            triggered = true
            return true
          }
          if shouldFire {
            onAuthorizeURL(url)
          }
        }
      }
    }

    let server = try CLITestHTTPServer { req in
      if req.method == "POST", req.path == "/api/v1/oauth/token" {
        return .json(object: [
          "access_token": "acc_tty_loopback",
          "refresh_token": "ref_tty_loopback",
          "family_id": "fam_tty_1",
          "scope": "drive:read drive:write offline_access",
          "expires_in": 3600,
        ])
      }
      if req.method == "GET", req.path == "/api/v1/me/capabilities" {
        return .json(object: [
          "user_id": "usr_tty",
          "capabilities": ["drive:read", "drive:write"],
          "features": ["external_lookups": true, "share_links": true],
          "server_version": "0.10.0",
        ])
      }
      return .json(status: 404, object: ["message": "not found"])
    }
    defer { server.stop() }

    let harness = try await CLITestHarness.make(signedIn: false)
    defer { harness.cleanup() }

    let baseURL = server.baseURLString
    let callbackGate = DispatchSemaphore(value: 0)
    let blockingIO = BlockingTTYIO { authURL in
      guard let comps = URLComponents(url: authURL, resolvingAgainstBaseURL: false),
            let items = comps.queryItems,
            let state = items.first(where: { $0.name == "state" })?.value,
            let redirectURI = items.first(where: { $0.name == "redirect_uri" })?.value,
            var cb = URLComponents(string: redirectURI) else {
        return
      }
      cb.queryItems = [
        URLQueryItem(name: "code", value: "auth_code_tty_1"),
        URLQueryItem(name: "state", value: state),
        URLQueryItem(name: "iss", value: baseURL),
      ]
      guard let cbURL = cb.url else { return }
      DispatchQueue.global(qos: .userInitiated).async {
        _ = callbackGate.wait(timeout: .now() + 10.0)
        Task {
          _ = try? await URLSession.shared.data(from: cbURL)
        }
      }
    }
    defer { blockingIO.unblockReadLine() }
    DispatchQueue.global(qos: .userInitiated).async {
      blockingIO.waitUntilReadLineEntered()
      callbackGate.signal()
    }

    let services = OutpostDriveCLIServices.makeForTesting(
      config: harness.services.config,
      layout: harness.layout,
      authStore: harness.authStore,
      customCAStore: harness.services.customCAStore,
      domainController: harness.services.domainController,
      materializedClient: harness.materializedClient,
      xpcClient: harness.xpcClient,
      urlOpener: harness.urlOpener,
      pasteboard: harness.pasteboard,
      fileOpener: harness.fileOpener,
      io: blockingIO,
      currentDirectoryProvider: { harness.tempDir.path },
      homeDirectoryURL: harness.tempDir,
      appVersion: "0.2.0"
    )

    let code = await OutpostDriveCLIRunner.runAsync(
      arguments: [
        "login",
        "--server", server.baseURLString,
        "--no-browser",
        "--json",
      ],
      services: services
    )
    XCTAssertEqual(code, 0, "stderr: \(blockingIO.stderr)")
    // Deterministically assert login returned while stdin readLine() was STILL blocked
    // on the semaphore — zero wall-clock assertions.
    XCTAssertTrue(blockingIO.isStillBlockedInReadLine)
    let out = try JSONDecoder().decode(CLILoginJSON.self, from: Data(blockingIO.stdout.utf8))
    XCTAssertTrue(out.signedIn)
    XCTAssertEqual(out.userId, "usr_tty")
  }

  func testLoginWithCallbackURLStdinRegistersDomainWithoutLeakingTokens() async throws {
    let server = try CLITestHTTPServer { req in
      if req.method == "POST", req.path == "/api/v1/oauth/token" {
        return .json(object: [
          "access_token": "acc_super_secret_token",
          "refresh_token": "ref_super_secret_token",
          "family_id": "fam_cli_1",
          "scope": "drive:read drive:write offline_access",
          "expires_in": 3600,
        ])
      }
      if req.method == "GET", req.path == "/api/v1/me/capabilities" {
        return .json(object: [
          "user_id": "usr_alice",
          "capabilities": ["drive:read", "drive:write"],
          "features": ["external_lookups": true, "share_links": true],
          "server_version": "0.10.0",
        ])
      }
      return .json(status: 404, object: ["message": "not found"])
    }
    defer { server.stop() }

    let harness = try await CLITestHarness.make(signedIn: false)
    defer { harness.cleanup() }

    let oauthIO = OAuthCallbackStdinIO(serverBaseURL: server.baseURLString)
    let services = OutpostDriveCLIServices.makeForTesting(
      config: harness.services.config,
      layout: harness.layout,
      authStore: harness.authStore,
      customCAStore: harness.services.customCAStore,
      domainController: harness.services.domainController,
      materializedClient: harness.materializedClient,
      xpcClient: harness.xpcClient,
      urlOpener: harness.urlOpener,
      pasteboard: harness.pasteboard,
      fileOpener: harness.fileOpener,
      io: oauthIO,
      currentDirectoryProvider: { harness.tempDir.path },
      homeDirectoryURL: harness.tempDir,
      appVersion: "0.2.0"
    )

    let code = await OutpostDriveCLIRunner.runAsync(
      arguments: [
        "login",
        "--server", server.baseURLString,
        "--no-browser",
        "--callback-url-stdin",
        "--user-id", "usr_alice",
        "--device-name", "Andrew's Mac",
        "--timeout-secs", "60",
        "--json",
      ],
      services: services
    )
    XCTAssertEqual(code, 0, "stderr: \(oauthIO.stderr)")

    // Tokens must NEVER appear in stdout or stderr!
    XCTAssertFalse(oauthIO.stdout.contains("acc_super_secret_token"))
    XCTAssertFalse(oauthIO.stdout.contains("ref_super_secret_token"))
    XCTAssertFalse(oauthIO.stderr.contains("acc_super_secret_token"))
    XCTAssertFalse(oauthIO.stderr.contains("ref_super_secret_token"))

    let out = try JSONDecoder().decode(CLILoginJSON.self, from: Data(oauthIO.stdout.utf8))
    XCTAssertTrue(out.signedIn)
    XCTAssertEqual(out.userId, "usr_alice")
    XCTAssertEqual(out.familyId, "fam_cli_1")
    XCTAssertEqual(out.mountpoint, harness.mountpointURL.path)

    // Domain registered with supportsSyncingTrash == false.
    XCTAssertEqual(harness.domainClient.addedDomains.count, 1)
    XCTAssertEqual(harness.domainClient.addedDomains.first?.supportsSyncingTrash, false)

    // Credentials persisted cleanly in storage.
    if case .ok(let saved) = harness.credStorage.read() {
      XCTAssertEqual(saved.refreshToken, "ref_super_secret_token")
    } else {
      XCTFail("Expected saved credentials")
    }

    // Reject missing --ca-cert file with exit 2.
    harness.io.reset()
    let badCACode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["logout", "--discard", "--json"],
      services: services
    )
    XCTAssertEqual(badCACode, 0)
    let missingCACode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["login", "--server", server.baseURLString, "--ca-cert", "/nonexistent/ca.pem", "--json"],
      services: harness.services
    )
    XCTAssertEqual(missingCACode, OutpostDriveCLIExitCode.invalidUsage.rawValue)
  }

  func testLogoutWithUnsentDirtyFilesGuardsThenExportsAndSerializesWithCompanionApp() async throws {
    final class RevokeCapture: @unchecked Sendable {
      let lock = NSLock()
      var tokens: [String] = []
    }
    let revokes = RevokeCapture()

    let server = try CLITestHTTPServer { req in
      if req.method == "POST", req.path == "/api/v1/oauth/revoke" {
        if let tok = req.formFields()["token"] {
          revokes.lock.withLock { revokes.tokens.append(tok) }
        }
        return .empty(status: 200)
      }
      return .json(status: 404, object: ["message": "not found"])
    }
    defer { server.stop() }

    let harness = try await CLITestHarness.make(instanceUrl: server.baseURLString)
    defer { harness.cleanup() }

    // Stage an unsent dirty file returned by `.preserveDirtyUserData` even though pending hint is 0.
    let preservedDir = harness.tempDir.appendingPathComponent("CloudStorage-Preserved", isDirectory: true)
    try FileManager.default.createDirectory(at: preservedDir, withIntermediateDirectories: true)
    try Data("unsaved flight notes".utf8).write(to: preservedDir.appendingPathComponent("notes.md"))
    harness.domainClient.removeReturnURL = preservedDir

    // 1. Reject dangerous export path inside the Drive mountpoint BEFORE detaching!
    let unsafeExportPath = harness.mountpointURL.appendingPathComponent("backup").path
    let unsafeCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["logout", "--export-unsaved", unsafeExportPath, "--json"],
      services: harness.services
    )
    XCTAssertEqual(unsafeCode, OutpostDriveCLIExitCode.invalidUsage.rawValue)
    XCTAssertTrue(harness.domainClient.removeModes.isEmpty)

    // 2. Non-TTY `logout --json` without flags discovers dirty files, reconnects the domain
    //    so the user is NOT left stuck with an unmounted drive (Critic #2), preserves the
    //    staged dirty folder pointer, keeps credentials intact, and exits 4 (`dirty_files_held`)!
    harness.io.reset()
    let heldCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["logout", "--json"],
      services: harness.services
    )
    XCTAssertEqual(heldCode, OutpostDriveCLIExitCode.blockedByGuard.rawValue)
    let errEnv = try harness.decodeStderrError()
    XCTAssertEqual(errEnv.error.code, "dirty_files_held")
    XCTAssertTrue(revokes.lock.withLock { revokes.tokens.isEmpty })
    // Domain was re-registered cleanly (never left stuck detached!).
    let liveDomains = try await harness.domainClient.domains()
    XCTAssertEqual(liveDomains.count, 1)
    XCTAssertEqual(liveDomains.first?.supportsSyncingTrash, false)
    if case .ok = harness.credStorage.read() {
      // Credentials still intact until export/discard!
    } else {
      XCTFail("Credentials must remain intact while dirty hold awaits user decision")
    }

    // Spec #1: Reconnecting after non-interactive logout restores `notes.md` back into the live mountpoint!
    let restoredNotesURL = harness.mountpointURL.appendingPathComponent("notes.md")
    XCTAssertEqual(try String(contentsOf: restoredNotesURL, encoding: .utf8), "unsaved flight notes")

    // Simulate fileproviderd returning that still-unsynced file on the next detach in step 3.
    let nextPreservedDir = harness.tempDir.appendingPathComponent("CloudStorage-Preserved-2", isDirectory: true)
    try FileManager.default.createDirectory(at: nextPreservedDir, withIntermediateDirectories: true)
    try FileManager.default.copyItem(at: restoredNotesURL, to: nextPreservedDir.appendingPathComponent("notes.md"))
    harness.domainClient.removeReturnURL = nextPreservedDir

    // 3. Race CLI `logout --export-unsaved` CONCURRENTLY against a real companion app
    //    `DriveSignOutCoordinator.signOut` sharing the exact same cross-process App Group lock
    //    (Critic #9)! Both serialize cleanly: token revoked ONCE, export verified, credentials wiped.
    let exportDir = harness.tempDir.appendingPathComponent("ExportedBackup", isDirectory: true)
    let companionExportDir = harness.tempDir.appendingPathComponent("CompanionBackup", isDirectory: true)
    let companionCoordinator = DriveSignOutCoordinator(
      layout: harness.layout,
      authStore: harness.authStore,
      domainController: harness.services.domainController
    )

    harness.io.reset()
    async let cliTask = OutpostDriveCLIRunner.runAsync(
      arguments: ["logout", "--export-unsaved", exportDir.path, "--json"],
      services: harness.services
    )
    async let appSignOutTask = companionCoordinator.signOut(
      mode: .exportAndSignOut(destinationDirectoryURL: companionExportDir)
    )

    let cliExit = await cliTask
    let appResult = try await appSignOutTask
    XCTAssertEqual(cliExit, 0, "stderr: \(harness.io.stderr)")
    guard case .completed = appResult else {
      return XCTFail("Expected concurrent companion signOut to complete cleanly after serialization, got \(appResult)")
    }

    // Exactly ONE of the two serialized callers exported the preserved dirty file and revoked the token!
    XCTAssertEqual(revokes.lock.withLock { revokes.tokens }, ["ref_test_secret"])
    let exportedAtCLI = FileManager.default.fileExists(atPath: exportDir.appendingPathComponent("notes.md").path)
    let exportedAtApp = FileManager.default.fileExists(atPath: companionExportDir.appendingPathComponent("notes.md").path)
    XCTAssertTrue(exportedAtCLI || exportedAtApp, "Expected unsaved file to be exported by serialized sign-out winner")
    if exportedAtCLI {
      XCTAssertEqual(
        try String(contentsOf: exportDir.appendingPathComponent("notes.md"), encoding: .utf8),
        "unsaved flight notes"
      )
    } else {
      XCTAssertEqual(
        try String(contentsOf: companionExportDir.appendingPathComponent("notes.md"), encoding: .utf8),
        "unsaved flight notes"
      )
    }
    XCTAssertEqual(harness.credStorage.read(), .empty)
  }

  func testLogoutInteractivePromptWaitAndDiscardAndSignedOutExit5() async throws {
    let harness = try await CLITestHarness.make(stdinLines: ["1"], isTTY: true)
    defer { harness.cleanup() }

    // Seed pending hint so interactive prompt triggers.
    harness.domainClient.pendingHintCount = 2

    // Choice 1 -> Wait to sync (exit 4, credentials intact).
    let waitCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["logout"],
      services: harness.services
    )
    XCTAssertEqual(waitCode, OutpostDriveCLIExitCode.blockedByGuard.rawValue)
    XCTAssertTrue(harness.io.stderr.contains("[1] Wait to sync"))
    if case .ok = harness.credStorage.read() {} else {
      XCTFail("Wait to sync must keep credentials intact")
    }

    // Explicit `--discard --json` -> wipes cleanly with `.removeAll` and exits 0.
    harness.io.reset()
    let discardCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["logout", "--discard", "--json"],
      services: harness.services
    )
    XCTAssertEqual(discardCode, 0)
    XCTAssertEqual(harness.domainClient.removeModes, [.removeAll])
    XCTAssertEqual(harness.credStorage.read(), .empty)

    // Subsequent `logout --json` while signed out -> exit 5 (`not_signed_in`).
    harness.io.reset()
    let signedOutCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["logout", "--json"],
      services: harness.services
    )
    XCTAssertEqual(signedOutCode, OutpostDriveCLIExitCode.authRequired.rawValue)
  }

  func testLoginLockedSameUserUnlocksAndUserMismatchAndAppTooOldReturnExactExitCodes() async throws {
    final class ServerMode: @unchecked Sendable {
      let lock = NSLock()
      var mode = "normal" // "normal" | "app_too_old"
    }
    let modeBox = ServerMode()

    let server = try CLITestHTTPServer { req in
      let currentMode = modeBox.lock.withLock { modeBox.mode }
      if req.method == "POST", req.path == "/api/v1/oauth/token" {
        if currentMode == "app_too_old" {
          return .json(status: 426, object: [
            "error": "app_too_old",
            "min_drive_protocol_revision": 9,
            "message": "Please update Outpost Drive.",
          ])
        }
        return .json(object: [
          "access_token": "acc_unlock_1",
          "refresh_token": "ref_unlock_1",
          "family_id": "fam_unlock_1",
          "scope": "drive:read drive:write offline_access",
          "expires_in": 3600,
        ])
      }
      if req.method == "GET", req.path == "/api/v1/me/capabilities" {
        return .json(object: [
          "user_id": "usr_alice",
          "capabilities": ["drive:read", "drive:write"],
        ])
      }
      if req.method == "POST", req.path == "/api/v1/oauth/revoke" {
        return .empty(status: 200)
      }
      return .json(status: 404, object: ["message": "not found"])
    }
    defer { server.stop() }

    let harness = try await CLITestHarness.make(signedIn: false)
    defer { harness.cleanup() }

    let aliceKey = OutpostDriveAccountKey(instanceUrl: server.baseURLString, userId: "usr_alice")
    // Seed locked Alice account with an Available Offline mark.
    try harness.services.availableOfflineMarksStore.setMark(
      AvailableOfflineMark(
        itemId: "itm_keep",
        itemKind: .file,
        itemName: "keep.txt",
        relativePath: "keep.txt",
        markedAt: "2026-01-01T00:00:00Z"
      ),
      account: aliceKey
    )
    try harness.services.controlStateStore.setLockState(
      DriveAccountLockState(
        isLocked: true,
        instanceUrl: server.baseURLString,
        userId: "usr_alice",
        reason: "sign_out_others",
        lockedAt: "2026-01-01T00:00:00Z"
      )
    )

    func makeOAuthServices(_ io: OAuthCallbackStdinIO) -> OutpostDriveCLIServices {
      OutpostDriveCLIServices.makeForTesting(
        config: harness.services.config,
        layout: harness.layout,
        authStore: harness.authStore,
        customCAStore: harness.services.customCAStore,
        domainController: harness.services.domainController,
        materializedClient: harness.materializedClient,
        xpcClient: harness.xpcClient,
        urlOpener: harness.urlOpener,
        pasteboard: harness.pasteboard,
        fileOpener: harness.fileOpener,
        io: io,
        currentDirectoryProvider: { harness.tempDir.path },
        homeDirectoryURL: harness.tempDir,
        appVersion: "0.2.0"
      )
    }

    // 1. `--user-id usr_bob` disagrees with server `usr_alice` -> exit 4, credentials not saved!
    let mismatchIO = OAuthCallbackStdinIO(serverBaseURL: server.baseURLString)
    let mismatchCode = await OutpostDriveCLIRunner.runAsync(
      arguments: [
        "login", "--server", server.baseURLString,
        "--no-browser", "--callback-url-stdin",
        "--user-id", "usr_bob", "--json",
      ],
      services: makeOAuthServices(mismatchIO)
    )
    XCTAssertEqual(mismatchCode, OutpostDriveCLIExitCode.blockedByGuard.rawValue)
    XCTAssertEqual(harness.credStorage.read(), .empty)

    // 2. `426 app_too_old` -> exit 7 (`protocolIncompatible`).
    modeBox.lock.withLock { modeBox.mode = "app_too_old" }
    let oldIO = OAuthCallbackStdinIO(serverBaseURL: server.baseURLString)
    let oldCode = await OutpostDriveCLIRunner.runAsync(
      arguments: [
        "login", "--server", server.baseURLString,
        "--no-browser", "--callback-url-stdin", "--json",
      ],
      services: makeOAuthServices(oldIO)
    )
    XCTAssertEqual(oldCode, OutpostDriveCLIExitCode.protocolIncompatible.rawValue)

    // 3. Normal same-user login unlocks locked Alice account and preserves Available Offline mark!
    modeBox.lock.withLock { modeBox.mode = "normal" }
    let unlockIO = OAuthCallbackStdinIO(serverBaseURL: server.baseURLString)
    let unlockCode = await OutpostDriveCLIRunner.runAsync(
      arguments: [
        "login", "--no-browser", "--callback-url-stdin", "--json",
      ],
      services: makeOAuthServices(unlockIO)
    )
    XCTAssertEqual(unlockCode, 0, "stderr: \(unlockIO.stderr)")
    let unlockOut = try JSONDecoder().decode(CLILoginJSON.self, from: Data(unlockIO.stdout.utf8))
    XCTAssertTrue(unlockOut.unlockedPreviousAccount)
    XCTAssertFalse(harness.services.controlStateStore.isLocked())
    XCTAssertEqual(harness.services.availableOfflineMarksStore.allMarks(forAccount: aliceKey).map(\.itemId), ["itm_keep"])
  }

  func testLogoutDefaultExportUnsavedDirectoryUsesHomeUnsavedBackupFolder() async throws {
    let harness = try await CLITestHarness.make()
    defer { harness.cleanup() }

    let preservedDir = harness.tempDir.appendingPathComponent("CloudStorage-DefaultExport", isDirectory: true)
    try FileManager.default.createDirectory(at: preservedDir, withIntermediateDirectories: true)
    try Data("draft content".utf8).write(to: preservedDir.appendingPathComponent("draft.txt"))
    harness.domainClient.removeReturnURL = preservedDir

    let code = await OutpostDriveCLIRunner.runAsync(
      arguments: ["logout", "--export-unsaved", "--json"],
      services: harness.services
    )
    XCTAssertEqual(code, 0, "stderr: \(harness.io.stderr)")
    let out = try harness.decodeStdoutJSON(CLILogoutJSON.self)
    let expectedDir = harness.tempDir.appendingPathComponent("Outpost Drive (Unsaved Backup)", isDirectory: true).path
    XCTAssertEqual(out.exportedDir, expectedDir)
    XCTAssertEqual(
      try String(contentsOf: URL(fileURLWithPath: expectedDir).appendingPathComponent("draft.txt"), encoding: .utf8),
      "draft content"
    )
  }

  func testLoginRollsBackCredentialsWhenDomainRegistrationFails() async throws {
    let server = try CLITestHTTPServer { req in
      if req.method == "POST", req.path == "/api/v1/oauth/token" {
        return .json(object: [
          "access_token": "acc_rollback",
          "refresh_token": "ref_rollback",
          "family_id": "fam_rollback",
          "scope": "drive:read drive:write offline_access",
          "expires_in": 3600,
        ])
      }
      if req.method == "GET", req.path == "/api/v1/me/capabilities" {
        return .json(object: ["user_id": "usr_alice", "capabilities": ["drive:read"]])
      }
      if req.method == "POST", req.path == "/api/v1/oauth/revoke" {
        return .empty(status: 200)
      }
      return .json(status: 404, object: ["message": "not found"])
    }
    defer { server.stop() }

    let harness = try await CLITestHarness.make(signedIn: false)
    defer { harness.cleanup() }
    harness.domainClient.addDomainError = DriveDomainLifecycleError.managerUnavailable(domainIdentifier: "domain")

    let oauthIO = OAuthCallbackStdinIO(serverBaseURL: server.baseURLString)
    let services = OutpostDriveCLIServices.makeForTesting(
      config: harness.services.config,
      layout: harness.layout,
      authStore: harness.authStore,
      customCAStore: harness.services.customCAStore,
      domainController: harness.services.domainController,
      materializedClient: harness.materializedClient,
      xpcClient: harness.xpcClient,
      urlOpener: harness.urlOpener,
      pasteboard: harness.pasteboard,
      fileOpener: harness.fileOpener,
      io: oauthIO,
      currentDirectoryProvider: { harness.tempDir.path },
      homeDirectoryURL: harness.tempDir,
      appVersion: "0.2.0"
    )

    let code = await OutpostDriveCLIRunner.runAsync(
      arguments: ["login", "--server", server.baseURLString, "--no-browser", "--callback-url-stdin", "--json"],
      services: services
    )
    XCTAssertEqual(code, OutpostDriveCLIExitCode.serviceUnavailable.rawValue)
    // Credentials were rolled back cleanly so user is not stuck in `already_signed_in`!
    XCTAssertEqual(harness.credStorage.read(), .empty)
    XCTAssertFalse(harness.authStore.getSignInMarker().signedIn)
  }

  func testLoginUnlockAndLogoutCancelRestorePreservedDirtyFilesAndStatusSurfacesUpdateSoon() async throws {
    let server = try CLITestHTTPServer { req in
      if req.method == "POST", req.path == "/api/v1/oauth/token" {
        return .json(object: [
          "access_token": "acc_restore_cli",
          "refresh_token": "ref_restore_cli",
          "family_id": "fam_restore_cli",
          "scope": "drive:read drive:write offline_access",
          "expires_in": 3600,
        ])
      }
      if req.method == "GET", req.path == "/api/v1/me/capabilities" {
        return .json(object: [
          "user_id": "usr_alice",
          "capabilities": ["drive:read", "drive:write"],
        ])
      }
      if req.method == "GET", req.path == "/api/v1/meta" {
        return .json(object: [
          "server_version": "1.5.0",
          "drive_protocol_revision": 2,
          "min_drive_protocol_revision": 1,
          "warn_drive_protocol_revision": 2,
        ])
      }
      return .json(status: 404, object: ["message": "not found"])
    }
    defer { server.stop() }

    let harness = try await CLITestHarness.make(signedIn: false)
    defer { harness.cleanup() }
    try FileManager.default.createDirectory(at: harness.mountpointURL, withIntermediateDirectories: true)

    // Stage a locked account with a preserved dirty file `notes/draft.md`.
    let stagedDir = harness.layout.preservedDirtyDirectoryURL.appendingPathComponent("dirty-locked", isDirectory: true)
    try FileManager.default.createDirectory(
      at: stagedDir.appendingPathComponent("notes", isDirectory: true),
      withIntermediateDirectories: true
    )
    try Data("unsaved cli draft".utf8).write(to: stagedDir.appendingPathComponent("notes/draft.md"))
    try harness.services.controlStateStore.setLockState(
      DriveAccountLockState(
        isLocked: true,
        instanceUrl: server.baseURLString,
        userId: "usr_alice",
        reason: "session_revoked",
        preservedDirtyPath: stagedDir.path,
        lockedAt: "2026-12-24T10:00:00Z"
      )
    )

    let oauthIO = OAuthCallbackStdinIO(serverBaseURL: server.baseURLString)
    let oauthServices = OutpostDriveCLIServices.makeForTesting(
      config: harness.services.config,
      layout: harness.layout,
      authStore: harness.authStore,
      customCAStore: harness.services.customCAStore,
      domainController: harness.services.domainController,
      materializedClient: harness.materializedClient,
      xpcClient: harness.xpcClient,
      urlOpener: harness.urlOpener,
      pasteboard: harness.pasteboard,
      fileOpener: harness.fileOpener,
      io: oauthIO,
      currentDirectoryProvider: { harness.tempDir.path },
      homeDirectoryURL: harness.tempDir,
      appVersion: "0.2.0"
    )

    // 1. Same-user `login` unlocks, restores `notes/draft.md` into the mountpoint, clears
    //    `preserved_dirty_path`, AND records `.updateSoon` from `GET /api/v1/meta`!
    let loginCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["login", "--no-browser", "--callback-url-stdin", "--json"],
      services: oauthServices
    )
    XCTAssertEqual(loginCode, 0, "stderr: \(oauthIO.stderr)")
    let loginOut = try JSONDecoder().decode(CLILoginJSON.self, from: Data(oauthIO.stdout.utf8))
    XCTAssertTrue(loginOut.unlockedPreviousAccount)
    XCTAssertNil(loginOut.preservedDirtyPath)
    XCTAssertEqual(loginOut.restoredFiles, ["notes/draft.md"])
    XCTAssertEqual(
      try String(contentsOf: harness.mountpointURL.appendingPathComponent("notes/draft.md"), encoding: .utf8),
      "unsaved cli draft"
    )
    XCTAssertFalse(FileManager.default.fileExists(atPath: stagedDir.path))
    XCTAssertNil(harness.services.controlStateStore.load()?.lockState.preservedDirtyPath)

    // 2. `status --json` surfaces `.updateSoon` recorded from `/api/v1/meta`.
    let statusCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["status", "--json"],
      services: harness.services
    )
    XCTAssertEqual(statusCode, 0, "stderr: \(harness.io.stderr)")
    let statusOut = try harness.decodeStdoutJSON(CLIStatusJSON.self)
    XCTAssertEqual(statusOut.compatibility?.status, .updateSoon)
    XCTAssertEqual(statusOut.compatibility?.serverWarnProtocolRevision, 2)

    // 3. Non-interactive `logout` discovering a dirty file during detach reconnects AND restores it!
    let detachedDirty = harness.tempDir.appendingPathComponent("DetachedDirtyCLI", isDirectory: true)
    try FileManager.default.createDirectory(at: detachedDirty, withIntermediateDirectories: true)
    try Data("cancel logout edit".utf8).write(to: detachedDirty.appendingPathComponent("cancel-me.txt"))
    harness.domainClient.removeReturnURL = detachedDirty
    harness.io.reset()

    let logoutCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["logout"],
      services: harness.services
    )
    XCTAssertEqual(logoutCode, OutpostDriveCLIExitCode.blockedByGuard.rawValue)
    XCTAssertTrue(harness.io.stderr.contains("restored 1 unsaved file: cancel-me.txt"), "stderr: \(harness.io.stderr)")
    XCTAssertEqual(
      try String(contentsOf: harness.mountpointURL.appendingPathComponent("cancel-me.txt"), encoding: .utf8),
      "cancel logout edit"
    )
    XCTAssertNil(harness.services.controlStateStore.load()?.lockState.preservedDirtyPath)
  }
}
