import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveCLICore
import OutpostDriveFileProviderAdapter
import OutpostDriveMacCore
import OutpostFileProviderCore
import UniformTypeIdentifiers
import XCTest

final class LiveCLIAndRevocationIntegrationTests: XCTestCase {
  func testLiveCLICommandsJSONStatusCacheShareConflictsAndLogout() async throws {
    let outpostBin = try LiveOutpostBinaryResolver.resolveBinaryPath(envVar: "OUTPOST_BIN")
    let server = try await LiveOutpostServer.start(outpostBinaryPath: outpostBin)
    defer { server.stop() }
    let admin = try await server.setupAdminUser()

    let stack = try LiveMacDriveClientStack(
      caCertURL: server.pki.caCertURL,
      appVersion: "0.3.1-cli",
      deviceName: "MacBook-CLI-CI"
    )
    defer { stack.cleanup() }
    let login = try await stack.signInViaLoopbackPKCE(
      server: server,
      adminSession: admin,
      deviceName: "MacBook-CLI-CI",
      appVersion: "0.3.1-cli"
    )

    // Create a file through the adapter so FileProviderStateStore caches it with its real ID/path.
    let cliFileURL = stack.rootDir.appendingPathComponent("cli-report.md")
    try Data("v1-cli-content".utf8).write(to: cliFileURL)
    let cliFileCreateRes = try await stack.adapter.createItemAsync(
      template: IntegrationStubFileProviderItem(
        parentIdentifier: .rootContainer,
        filename: "cli-report.md",
        contentType: .plainText,
        documentSize: 14
      ),
      fields: [.filename, .contents],
      contents: cliFileURL
    )
    let cliFileItem = try XCTUnwrap(cliFileCreateRes.item)
    let cliFileVersion = try XCTUnwrap(cliFileItem.itemVersion)
    let cliItemId = cliFileItem.itemIdentifier.rawValue

    // Reflect materialized item in materializedClient for `status` & `cache status`.
    stack.materializedClient.materializedItems = [
      MaterializedItemSummary(
        itemIdentifier: cliItemId,
        filename: "cli-report.md",
        documentSizeBytes: 14,
        allocatedBytes: 4096
      ),
    ]

    // 1. `outpost-drive status --json`
    stack.cliIO.reset()
    let statusCode = await OutpostDriveCLIRunner.runAsync(arguments: ["status", "--json"], services: stack.cliServices)
    XCTAssertEqual(statusCode, 0, "stderr: \(stack.cliIO.stderr)")
    let statusJSON = try stack.cliIO.decodeStdoutJSON(CLIStatusJSON.self)
    XCTAssertEqual(statusJSON.account, login.account)
    XCTAssertEqual(statusJSON.mountpoint, stack.mountpointURL.path)
    XCTAssertTrue(statusJSON.mounted)
    XCTAssertEqual(statusJSON.materializedBytes, 4096)

    // 2. `outpost-drive cache status --json`
    stack.cliIO.reset()
    let cacheCode = await OutpostDriveCLIRunner.runAsync(arguments: ["cache", "status", "--json"], services: stack.cliServices)
    XCTAssertEqual(cacheCode, 0, "stderr: \(stack.cliIO.stderr)")
    let cacheJSON = try stack.cliIO.decodeStdoutJSON(CLICacheStatusJSON.self)
    XCTAssertTrue(cacheJSON.osManagedApfs)
    XCTAssertEqual(cacheJSON.materializedBytes, 4096)
    XCTAssertEqual(cacheJSON.autoCachedBytes, 4096)

    // 3. `outpost-drive share create / list / revoke --json` against live server
    stack.cliIO.reset()
    let shareCreateCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["share", "create", "cli-report.md", "--label", "CLI Live Link", "--copy", "--json"],
      services: stack.cliServices
    )
    XCTAssertEqual(shareCreateCode, 0, "stderr: \(stack.cliIO.stderr)")
    let shareCreated = try stack.cliIO.decodeStdoutJSON(CLIShareCreateJSON.self)
    XCTAssertEqual(shareCreated.share.itemId, cliItemId)
    XCTAssertEqual(shareCreated.share.label, "CLI Live Link")
    XCTAssertTrue(shareCreated.copied)
    XCTAssertEqual(stack.cliPasteboard.lastCopied(), shareCreated.copyableURL)

    stack.cliIO.reset()
    let shareListCode = await OutpostDriveCLIRunner.runAsync(arguments: ["share", "list", "--json"], services: stack.cliServices)
    XCTAssertEqual(shareListCode, 0, "stderr: \(stack.cliIO.stderr)")
    let shareList = try stack.cliIO.decodeStdoutJSON(CLIShareListJSON.self)
    XCTAssertTrue(shareList.shares.contains { $0.id == shareCreated.share.id })

    stack.cliIO.reset()
    let shareRevokeCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["share", "revoke", shareCreated.share.id, "--json"],
      services: stack.cliServices
    )
    XCTAssertEqual(shareRevokeCode, 0, "stderr: \(stack.cliIO.stderr)")
    let shareRevoked = try stack.cliIO.decodeStdoutJSON(CLIShareRevokeJSON.self)
    XCTAssertEqual(shareRevoked.shareId, shareCreated.share.id)
    XCTAssertTrue(shareRevoked.revoked)

    // 4. Trigger a real 412 conflict, then resolve via `outpost-drive conflicts list / show / resolve --json`
    _ = try await server.webReplaceFile(
      itemId: cliItemId,
      name: "cli-report.md",
      contents: Data("v2-from-web".utf8),
      session: admin
    )
    let localEditURL = stack.rootDir.appendingPathComponent("cli-local-conflict.md")
    try Data("v2-from-mac-cli".utf8).write(to: localEditURL)
    do {
      _ = try await stack.adapter.modifyItemAsync(
        item: cliFileItem,
        baseVersion: cliFileVersion,
        changedFields: [.contents],
        contents: localEditURL
      )
      XCTFail("Expected conflict staging")
    } catch let nsErr as NSError {
      XCTAssertEqual(nsErr.code, NSFileProviderError.cannotSynchronize.rawValue)
    }

    stack.cliIO.reset()
    let conflictsListCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["conflicts", "list", "--json"],
      services: stack.cliServices
    )
    XCTAssertEqual(conflictsListCode, 0, "stderr: \(stack.cliIO.stderr)")
    let conflictsList = try stack.cliIO.decodeStdoutJSON(CLIConflictsListJSON.self)
    let conflict = try XCTUnwrap(conflictsList.conflicts.first { $0.itemId == cliItemId })

    stack.cliIO.reset()
    let conflictsShowCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["conflicts", "show", conflict.id, "--json"],
      services: stack.cliServices
    )
    XCTAssertEqual(conflictsShowCode, 0, "stderr: \(stack.cliIO.stderr)")
    let shown = try stack.cliIO.decodeStdoutJSON(CLIConflictItemJSON.self)
    XCTAssertEqual(shown.id, conflict.id)

    stack.cliIO.reset()
    let conflictsResolveCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["conflicts", "resolve", conflict.id, "--keep-mine", "--json"],
      services: stack.cliServices
    )
    XCTAssertEqual(conflictsResolveCode, 0, "stderr: \(stack.cliIO.stderr)")
    let resolved = try stack.cliIO.decodeStdoutJSON(CLIConflictResolveJSON.self)
    XCTAssertEqual(resolved.resolvedCount, 1)
    let (finalBytes, _) = try await server.webDownloadItem(itemId: cliItemId, session: admin)
    XCTAssertEqual(String(data: finalBytes, encoding: .utf8), "v2-from-mac-cli")

    // 5. `outpost-drive logout --discard --json` revokes token on live server and clears local credentials!
    stack.cliIO.reset()
    let logoutCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["logout", "--discard", "--json"],
      services: stack.cliServices
    )
    XCTAssertEqual(logoutCode, 0, "stderr: \(stack.cliIO.stderr)")
    XCTAssertNil(stack.credentialStorage.currentRecord())
    XCTAssertTrue(stack.domainClient.snapshotRemovedModes().contains(.removeAll))
    let devicesAfterLogout = try await server.listDevices(session: admin)
    XCTAssertFalse(
      devicesAfterLogout.contains { ($0["id"] as? String) == login.familyId && ($0["status"] as? String) == "active" },
      "Revoked CLI logout device should no longer appear active in Signed-in devices"
    )
  }

  func testOnlineSSEAndOfflineReconnectLockVsWipeRevocations() async throws {
    let outpostBin = try LiveOutpostBinaryResolver.resolveBinaryPath(envVar: "OUTPOST_BIN")
    let server = try await LiveOutpostServer.start(outpostBinaryPath: outpostBin)
    defer { server.stop() }
    let admin = try await server.setupAdminUser()

    // Helper that seeds an Available Offline mark + unresolved conflict envelope on a stack.
    func seedDurableMarkAndConflict(on stack: LiveMacDriveClientStack, account: OutpostDriveAccountKey) throws -> String {
      try stack.marksStore.setMark(
        AvailableOfflineMark(
          itemId: "drv_keep_1",
          itemKind: .file,
          itemName: "flight-notes.md",
          relativePath: "flight-notes.md",
          markedAt: "2026-12-24T00:00:00Z",
          markedBy: .app
        ),
        account: account
      )
      let staged = stack.rootDir.appendingPathComponent("flight-local-\(UUID().uuidString.lowercased()).md")
      try Data("unsent-conflict-bytes".utf8).write(to: staged)
      let written = try stack.conflictHandoffStore.writeConflict(
        FileProviderConflictWriteInput(
          conflictId: "cnf_lock_check_\(UUID().uuidString.lowercased())",
          instanceUrl: account.instanceUrl,
          userId: account.userId,
          conflictKind: .versionConflict,
          mutationKind: .fileEdit,
          itemId: "drv_keep_1",
          itemKind: .file,
          itemName: "flight-notes.md",
          idempotencyKey: UUID().uuidString.lowercased(),
          createdAt: "2026-12-24T00:00:00Z",
          localSourceURL: staged,
          localModifiedAt: "2026-12-24T00:00:00Z",
          serverWriteEtag: "\"w1\""
        )
      )
      return written.envelope.conflictId
    }

    // === Case A: Online SSE + token-confirmed LOCK (`POST /api/v1/me/devices/sign-out-others`) ===
    do {
      let stack = try LiveMacDriveClientStack(caCertURL: server.pki.caCertURL, deviceName: "Online-Mac-Lock")
      defer { stack.cleanup() }
      let login = try await stack.signInViaLoopbackPKCE(server: server, adminSession: admin, deviceName: "Online-Mac-Lock")
      let conflictId = try seedDurableMarkAndConflict(on: stack, account: login.account)

      let sseConnected = expectation(description: "Case A SSE connected")
      let connectedGate = IntegrationOnceGate()
      let lockOutcomeBox = LockedOutcomeBox()
      let lockCompleted = expectation(description: "Case A online lock teardown completed")
      let lockGate = IntegrationOnceGate()

      let sse = stack.makeLiveSSEClient(
        onAuthRevoked: { reason in
          let outcome = await stack.revocationCoordinator.handleOnlineAuthRevoked(reason: reason)
          lockOutcomeBox.set(outcome)
          lockGate.runOnce { lockCompleted.fulfill() }
        },
        onConnectionStateChanged: { connected in
          if connected { connectedGate.runOnce { sseConnected.fulfill() } }
        }
      )
      await sse.start()
      defer { Task { await sse.stop() } }
      await fulfillment(of: [sseConnected], timeout: 15.0)

      // Trigger bulk sign-out-others from browser session -> live SSE `auth.revoked` -> token confirms `lock`!
      try await server.signOutOtherDevices(session: admin)
      await fulfillment(of: [lockCompleted], timeout: 15.0)
      await sse.stop()

      guard case .locked(let lockedAccount, _, _, _) = lockOutcomeBox.get() else {
        return XCTFail("Expected .locked outcome on bulk sign-out, got: \(String(describing: lockOutcomeBox.get()))")
      }
      XCTAssertEqual(lockedAccount, login.account)
      XCTAssertNil(stack.credentialStorage.currentRecord(), "Credentials must be cleared on lock")
      XCTAssertTrue(stack.controlStateStore.isLocked())
      XCTAssertTrue(stack.domainClient.snapshotRemovedModes().contains(.preserveDirtyUserData))
      // Conflicts (including staged local file bytes!) and Available Offline marks MUST survive `lock`!
      XCTAssertEqual(stack.marksStore.allMarks(forAccount: login.account).count, 1)
      let survivingConflict = try XCTUnwrap(
        stack.conflictHandoffStore.listConflictEnvelopes().first { $0.conflictId == conflictId },
        "Unresolved conflict MUST survive lock revocation"
      )
      let stagedRelPath = try XCTUnwrap(survivingConflict.localVersion.relativePath)
      let stagedURL = stack.conflictHandoffStore.rootDirectoryURL.appendingPathComponent(stagedRelPath)
      XCTAssertEqual(try Data(contentsOf: stagedURL), Data("unsent-conflict-bytes".utf8))
    }

    // === Case B: Online SSE + token-confirmed WIPE (`DELETE /api/v1/me/devices/{id}`) ===
    do {
      let stack = try LiveMacDriveClientStack(caCertURL: server.pki.caCertURL, deviceName: "Online-Mac-Wipe")
      defer { stack.cleanup() }
      let login = try await stack.signInViaLoopbackPKCE(server: server, adminSession: admin, deviceName: "Online-Mac-Wipe")
      _ = try seedDurableMarkAndConflict(on: stack, account: login.account)

      let sseConnected = expectation(description: "Case B SSE connected")
      let connectedGate = IntegrationOnceGate()
      let wipeOutcomeBox = LockedOutcomeBox()
      let wipeCompleted = expectation(description: "Case B online wipe teardown completed")
      let wipeGate = IntegrationOnceGate()

      let sse = stack.makeLiveSSEClient(
        onAuthRevoked: { reason in
          let outcome = await stack.revocationCoordinator.handleOnlineAuthRevoked(reason: reason)
          wipeOutcomeBox.set(outcome)
          wipeGate.runOnce { wipeCompleted.fulfill() }
        },
        onConnectionStateChanged: { connected in
          if connected { connectedGate.runOnce { sseConnected.fulfill() } }
        }
      )
      await sse.start()
      defer { Task { await sse.stop() } }
      await fulfillment(of: [sseConnected], timeout: 15.0)

      // Single-device revoke triggers terminal `wipe`!
      try await server.revokeDevice(id: login.familyId, session: admin)
      await fulfillment(of: [wipeCompleted], timeout: 15.0)
      await sse.stop()

      guard case .wiped = wipeOutcomeBox.get() else {
        return XCTFail("Expected .wiped outcome on single-device revoke, got: \(String(describing: wipeOutcomeBox.get()))")
      }
      XCTAssertNil(stack.credentialStorage.currentRecord())
      XCTAssertFalse(stack.controlStateStore.isLocked())
      XCTAssertTrue(stack.domainClient.snapshotRemovedModes().contains(.removeAll))
      XCTAssertTrue(stack.marksStore.allMarks().isEmpty, "Wipe must erase Available Offline marks")
      XCTAssertTrue(stack.conflictHandoffStore.listConflictEnvelopes().isEmpty, "Wipe must erase conflicts")
    }

    // === Case C: Offline reconnect LOCK (conflicts survive, same-user re-sign-in unlocks) ===
    do {
      let stack = try LiveMacDriveClientStack(caCertURL: server.pki.caCertURL, deviceName: "Offline-Mac-Lock")
      defer { stack.cleanup() }
      let login = try await stack.signInViaLoopbackPKCE(server: server, adminSession: admin, deviceName: "Offline-Mac-Lock")
      let conflictId = try seedDurableMarkAndConflict(on: stack, account: login.account)

      // While device is offline (no SSE), user signs out other devices -> server marks family locked.
      try await server.signOutOtherDevices(session: admin)

      // Device reconnects and attempts refresh -> server returns `invalid_grant` with `revocation_action: "lock"`.
      let refreshResult = stack.authStore.refresh(options: RefreshOptions(force: true))
      guard case .revoked(let action) = refreshResult else {
        return XCTFail("Expected .revoked(.lock) on offline reconnect refresh, got: \(refreshResult)")
      }
      XCTAssertEqual(action, DriveRevocationAction.lock)

      let outcome = await stack.revocationCoordinator.executePendingRevocationIfNeeded()
      guard case .locked = outcome else {
        return XCTFail("Expected .locked teardown on pending revocation marker, got: \(String(describing: outcome))")
      }
      XCTAssertTrue(stack.controlStateStore.isLocked())
      XCTAssertTrue(stack.conflictHandoffStore.listConflictEnvelopes().contains { $0.conflictId == conflictId })

      // Same-user re-sign-in unlocks cleanly while keeping unresolved conflicts + marks intact!
      _ = try await stack.signInViaLoopbackPKCE(server: server, adminSession: admin, deviceName: "Offline-Mac-Lock")
      XCTAssertFalse(stack.controlStateStore.isLocked())
      XCTAssertTrue(stack.conflictHandoffStore.listConflictEnvelopes().contains { $0.conflictId == conflictId })
      XCTAssertEqual(stack.marksStore.allMarks(forAccount: login.account).count, 1)
    }

    // === Case D: Offline reconnect LOCK -> upgraded to WIPE (`POST /api/v1/me/devices/{id}/wipe`) ===
    do {
      let stack = try LiveMacDriveClientStack(caCertURL: server.pki.caCertURL, deviceName: "Offline-Mac-Wipe")
      defer { stack.cleanup() }
      let login = try await stack.signInViaLoopbackPKCE(server: server, adminSession: admin, deviceName: "Offline-Mac-Wipe")
      _ = try seedDurableMarkAndConflict(on: stack, account: login.account)

      try await server.signOutOtherDevices(session: admin)
      let devicesLocked = try await server.listDevices(session: admin)
      XCTAssertTrue(
        devicesLocked.contains { ($0["id"] as? String) == login.familyId && ($0["status"] as? String) == "locked" },
        "Locked device should appear as status=locked before remote wipe upgrade"
      )

      // Upgrade locked device to remote wipe while offline!
      try await server.wipeLockedDevice(id: login.familyId, session: admin)

      let refreshResult = stack.authStore.refresh(options: RefreshOptions(force: true))
      guard case .revoked(let action) = refreshResult else {
        return XCTFail("Expected .revoked(.wipe) after locked device wipe upgrade, got: \(refreshResult)")
      }
      XCTAssertEqual(action, DriveRevocationAction.wipe)

      let outcome = await stack.revocationCoordinator.executePendingRevocationIfNeeded()
      guard case .wiped = outcome else {
        return XCTFail("Expected .wiped teardown, got: \(String(describing: outcome))")
      }
      XCTAssertNil(stack.credentialStorage.currentRecord())
      XCTAssertTrue(stack.marksStore.allMarks().isEmpty)
      XCTAssertTrue(stack.conflictHandoffStore.listConflictEnvelopes().isEmpty)
    }

    // === Case E: Direct offline single-device WIPE (`DELETE /api/v1/me/devices/{id}`) -> reconnect ===
    do {
      let stack = try LiveMacDriveClientStack(caCertURL: server.pki.caCertURL, deviceName: "Offline-Direct-Wipe")
      defer { stack.cleanup() }
      let login = try await stack.signInViaLoopbackPKCE(server: server, adminSession: admin, deviceName: "Offline-Direct-Wipe")
      _ = try seedDurableMarkAndConflict(on: stack, account: login.account)

      // While device is offline (no SSE), user directly revokes the active device -> wipe!
      try await server.revokeDevice(id: login.familyId, session: admin)

      let refreshResult = stack.authStore.refresh(options: RefreshOptions(force: true))
      guard case .revoked(let action) = refreshResult else {
        return XCTFail("Expected .revoked(.wipe) on direct offline device revoke, got: \(refreshResult)")
      }
      XCTAssertEqual(action, DriveRevocationAction.wipe)

      let outcome = await stack.revocationCoordinator.executePendingRevocationIfNeeded()
      guard case .wiped = outcome else {
        return XCTFail("Expected .wiped teardown, got: \(String(describing: outcome))")
      }
      XCTAssertNil(stack.credentialStorage.currentRecord())
      XCTAssertTrue(stack.marksStore.allMarks().isEmpty)
      XCTAssertTrue(stack.conflictHandoffStore.listConflictEnvelopes().isEmpty)
    }
  }
}

private final class LockedOutcomeBox: @unchecked Sendable {
  private let lock = NSLock()
  private var value: DriveRevocationOutcome?
  func get() -> DriveRevocationOutcome? { lock.withLock { value } }
  func set(_ next: DriveRevocationOutcome) { lock.withLock { value = next } }
}
