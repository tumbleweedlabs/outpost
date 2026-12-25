import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveFileProviderAdapter
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest

final class LiveAuthAndSyncIntegrationTests: XCTestCase {
  func testOAuthPKCELoopbackSignInCustomCAAndSignedInDevicesAttribution() async throws {
    let outpostBin = try LiveOutpostBinaryResolver.resolveBinaryPath(envVar: "OUTPOST_BIN")
    let server = try await LiveOutpostServer.start(outpostBinaryPath: outpostBin)
    defer { server.stop() }
    let admin = try await server.setupAdminUser()

    // 1. Without the ephemeral custom PEM CA configured, default OS TLS MUST reject the custom CA.
    let untrustedStack = try LiveMacDriveClientStack(caCertURL: nil)
    defer { untrustedStack.cleanup() }
    let untrustedSession = untrustedStack.sessionFactory.makeSession()
    defer { untrustedSession.invalidateAndCancel() }
    do {
      _ = try await untrustedSession.data(from: URL(string: "\(server.baseURL)/api/v1/meta")!)
      XCTFail("Expected TLS failure when connecting to self-signed custom CA without PEM trust configured")
    } catch let urlErr as URLError {
      let tlsCodes: Set<URLError.Code> = [
        .serverCertificateUntrusted,
        .serverCertificateHasUnknownRoot,
        .secureConnectionFailed,
      ]
      XCTAssertTrue(
        tlsCodes.contains(urlErr.code),
        "Expected TLS certificate rejection URLError, got: \(urlErr.code) (\(urlErr))"
      )
    }

    // 2. With the ephemeral PEM CA installed in OutpostDriveCustomCAStore, full loopback PKCE sign-in succeeds.
    let stack = try LiveMacDriveClientStack(
      caCertURL: server.pki.caCertURL,
      appVersion: "0.2.5-ci",
      deviceName: "MacBook-Pro-Integration"
    )
    defer { stack.cleanup() }

    let login = try await stack.signInViaLoopbackPKCE(
      server: server,
      adminSession: admin,
      deviceName: "MacBook-Pro-Integration",
      appVersion: "0.2.5-ci"
    )
    XCTAssertEqual(login.account.userId, admin.userId)
    XCTAssertEqual(login.scope, "drive:read drive:write offline_access")
    XCTAssertTrue(login.familyId.hasPrefix("oaf_"), "Expected oaf_* family id, got: \(login.familyId)")
    XCTAssertTrue(login.capabilities.capabilities.contains("drive_oauth"))

    // 3. Verify Signed-in devices attribution (kind: "drive", platform: "macos", device name & app_version).
    let devices = try await server.listDevices(session: admin)
    let driveDevice = try XCTUnwrap(
      devices.first { ($0["id"] as? String) == login.familyId },
      "Expected signed-in Drive device \(login.familyId) in GET /api/v1/me/devices: \(devices)"
    )
    XCTAssertEqual(driveDevice["kind"] as? String, "drive")
    XCTAssertEqual(driveDevice["platform"] as? String, "macos")
    XCTAssertEqual(driveDevice["name"] as? String, "MacBook-Pro-Integration")
    XCTAssertEqual(driveDevice["app_version"] as? String, "0.2.5-ci")
    XCTAssertEqual(driveDevice["status"] as? String, "active")

    // 4. Verify least-privilege Drive scope: non-Drive /api/v1/mail/accounts returns 403.
    let creds = try XCTUnwrap(stack.credentialStorage.currentRecord())
    let mailResp = try stack.httpClient.send(
      FileProviderHttpRequest(
        method: "GET",
        url: URL(string: "\(server.baseURL)/api/v1/mail/accounts")!,
        headers: [
          "Authorization": "Bearer \(creds.accessToken)",
          OutpostClientProfile.drive.protocolHeaderName: "\(RefreshOptions.defaultProtocolRevision)",
        ]
      )
    )
    XCTAssertEqual(mailResp.statusCode, 403)
  }

  func testLiveSSEWorkingSetRefreshDeltaSyncAnd410CursorExpiredRecovery() async throws {
    let outpostBin = try LiveOutpostBinaryResolver.resolveBinaryPath(envVar: "OUTPOST_BIN")
    let server = try await LiveOutpostServer.start(outpostBinaryPath: outpostBin)
    defer { server.stop() }
    let admin = try await server.setupAdminUser()

    let stack = try LiveMacDriveClientStack(caCertURL: server.pki.caCertURL)
    defer { stack.cleanup() }
    let login = try await stack.signInViaLoopbackPKCE(server: server, adminSession: admin)

    // Seed initial folder + file on server before initial enumeration.
    let folder = try await server.webCreateFolder(name: "Projects", session: admin)
    let folderId = try XCTUnwrap(folder["id"] as? String)
    let initialFile = try await server.webUploadFile(
      name: "alpha.txt",
      parentId: folderId,
      contents: Data("initial-alpha".utf8),
      session: admin
    )
    let initialFileId = try XCTUnwrap(initialFile["id"] as? String)

    // 1. Recursive full enumeration + capture baseline sync anchor.
    let rootItems = try await stack.adapter.enumerateAllItemsAsync(container: .rootContainer)
    XCTAssertTrue(rootItems.contains { $0.itemIdentifier.rawValue == folderId && $0.filename == "Projects" })
    let childItems = try await stack.adapter.enumerateAllItemsAsync(container: NSFileProviderItemIdentifier(folderId))
    XCTAssertTrue(childItems.contains { $0.itemIdentifier.rawValue == initialFileId && $0.filename == "alpha.txt" })

    let initialAnchorRaw = try await stack.adapter.currentSyncAnchorAsync()
    let initialAnchor = try XCTUnwrap(initialAnchorRaw)

    // 2. Start live SSE client and wait on observable connection + item.changed -> .workingSet signal (zero sleep!).
    let sseConnected = expectation(description: "SSE stream connected")
    let sseConnectedGate = IntegrationOnceGate()
    let sseEvents = IntegrationSSEEventCollector()

    let sseClient = stack.makeLiveSSEClient(
      debounceSeconds: 0.05,
      onConnectionStateChanged: { connected in
        if connected {
          sseConnectedGate.runOnce { sseConnected.fulfill() }
        }
      },
      onEvent: { event in
        sseEvents.record(event)
      }
    )
    await sseClient.start()
    defer {
      Task { await sseClient.stop() }
    }
    await fulfillment(of: [sseConnected], timeout: 15.0)

    let signalsBeforeSSE = stack.domainClient.workingSetSignals.value()
    let remoteFile = try await server.webUploadFile(
      name: "from-web.txt",
      parentId: folderId,
      contents: Data("live-sse-event".utf8),
      session: admin
    )
    let remoteFileId = try XCTUnwrap(remoteFile["id"] as? String)

    // Wait on BOTH the real SSE item.changed event and the debounced .workingSet signal.
    _ = try await sseEvents.waitForEvent(timeoutSeconds: 15.0) { event in
      if case .itemChanged(let changed) = event {
        return changed.resourceId == remoteFileId
      }
      return false
    }
    let signalsAfterSSE = try await stack.domainClient.workingSetSignals.wait(
      above: signalsBeforeSSE,
      timeoutSeconds: 15.0
    )
    XCTAssertGreaterThan(signalsAfterSSE, signalsBeforeSSE)

    // 3. Delta enumeration from `initialAnchor` picks up `from-web.txt` cleanly.
    let delta = try await stack.adapter.enumerateChangesAsync(since: initialAnchor)
    XCTAssertTrue(
      delta.updated.contains { $0.itemIdentifier.rawValue == remoteFileId && $0.filename == "from-web.txt" },
      "Delta sync should report newly uploaded item \(remoteFileId); updated=\(delta.updated.map(\.itemIdentifier.rawValue))"
    )
    await sseClient.stop()

    // 4. Real `410 sync_cursor_expired` recovery:
    //    Persist durable Available Offline mark + conflict envelope first to verify they survive 410 recovery.
    try stack.marksStore.setMark(
      AvailableOfflineMark(
        itemId: initialFileId,
        itemKind: .file,
        itemName: "alpha.txt",
        relativePath: "Projects/alpha.txt",
        markedAt: "2026-12-24T00:00:00Z",
        markedBy: .app
      ),
      account: login.account
    )
    let stagedLocalFile = stack.rootDir.appendingPathComponent("durable-conflict.txt")
    try Data("survives-410".utf8).write(to: stagedLocalFile)
    let writtenConflict = try stack.conflictHandoffStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cnf_410_durable",
        instanceUrl: server.baseURL,
        userId: admin.userId,
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: initialFileId,
        itemKind: .file,
        itemName: "alpha.txt",
        parentId: folderId,
        idempotencyKey: UUID().uuidString.lowercased(),
        createdAt: "2026-12-24T00:00:00Z",
        localSourceURL: stagedLocalFile,
        localModifiedAt: "2026-12-24T00:00:00Z",
        serverWriteEtag: "\"etag-prev\""
      )
    )

    // Create a post-prune item on live server and advance workspace_sync_state.pruned_before_seq
    // strictly above `delta.nextAnchor` so GET /api/v1/sync/changes returns HTTP 410 sync_cursor_expired!
    let afterPrune = try await server.webUploadFile(
      name: "after-prune.txt",
      parentId: folderId,
      contents: Data("recovered-after-410".utf8),
      session: admin
    )
    let afterPruneId = try XCTUnwrap(afterPrune["id"] as? String)
    _ = try server.advancePrunedBeforeSeqToLatest()

    do {
      _ = try await stack.adapter.enumerateChangesAsync(since: delta.nextAnchor)
      XCTFail("Expected NSFileProviderError.syncAnchorExpired when server returns 410 sync_cursor_expired")
    } catch let nsErr as NSError {
      XCTAssertEqual(nsErr.domain, NSFileProviderErrorDomain)
      XCTAssertEqual(nsErr.code, NSFileProviderError.syncAnchorExpired.rawValue)
    }
    let observed410 = stack.httpClient.snapshotExchanges().contains { ex in
      ex.path.contains("/sync/changes") && ex.statusCode == 410
    }
    XCTAssertTrue(observed410, "Expected real HTTP 410 response from live server /sync/changes")

    // Re-enumerate full tree + new sync anchor -> recovers `after-prune.txt` and preserves durable marks & conflicts!
    let recoveredChildren = try await stack.adapter.enumerateAllItemsAsync(container: NSFileProviderItemIdentifier(folderId))
    XCTAssertTrue(recoveredChildren.contains { $0.itemIdentifier.rawValue == afterPruneId && $0.filename == "after-prune.txt" })
    let freshAnchorRaw = try await stack.adapter.currentSyncAnchorAsync()
    let freshAnchor = try XCTUnwrap(freshAnchorRaw)
    let postRecoveryDelta = try await stack.adapter.enumerateChangesAsync(since: freshAnchor)
    XCTAssertFalse(postRecoveryDelta.moreComing)

    XCTAssertEqual(stack.marksStore.allMarks(forAccount: login.account).map(\.itemId), [initialFileId])
    XCTAssertTrue(
      stack.conflictHandoffStore.listConflictEnvelopes().contains { $0.conflictId == writtenConflict.envelope.conflictId },
      "Durable conflict must survive 410 sync_cursor_expired recovery"
    )
  }
}
