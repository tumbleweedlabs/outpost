import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest
@testable import OutpostDriveCLICore

final class CLIConflictsAndShareTests: XCTestCase {
  func testConflictsListShowOpenAndResolveSingleAndBulk() async throws {
    let server = try CLITestHTTPServer { req in
      if req.method == "GET", req.path == "/api/v1/drive/items/itm_1" {
        return .json(object: [
          "id": "itm_1",
          "name": "budget.md",
          "kind": "file",
          "size_bytes": 14,
          "write_etag": "\"etag-server-2\"",
          "starred": false,
          "hidden": false,
        ])
      }
      if req.method == "POST", req.path == "/api/v1/drive/items/upload" {
        return .json(status: 201, object: [
          "id": "itm_copy_1",
          "name": req.queryItems["name"] ?? "budget.md",
          "kind": "file",
          "size_bytes": req.body.count,
          "etag": "\"etag-server-3\"",
          "write_etag": "\"etag-server-3\"",
          "starred": false,
          "hidden": false,
        ])
      }
      if req.method == "POST", req.path == "/api/v1/drive/trash/impact" {
        return .json(object: ["active_share_count": 1, "affected_item_count": 1])
      }
      if req.method == "GET", req.path == "/api/v1/shares" {
        return .json(object: [
          "items": [
            [
              "id": "shr_active_1",
              "item_id": "itm_shared",
              "item_name": "shared.pdf",
              "label": "Public Link",
              "permission": "read",
              "status": "active",
              "url": "/s/tok1",
              "can_copy": true,
              "password_protected": false,
              "can_reveal_password": false,
              "created_at": "2026-01-01T00:00:00Z",
              "updated_at": "2026-01-01T00:00:00Z",
            ],
          ],
          "has_more": false,
        ])
      }
      if req.method == "POST", req.path == "/api/v1/drive/trash" {
        return .empty(status: 204)
      }
      return .json(status: 404, object: ["message": "not found: \(req.method) \(req.path)"])
    }
    defer { server.stop() }

    let harness = try await CLITestHarness.make(instanceUrl: server.baseURLString)
    defer { harness.cleanup() }

    let account = OutpostDriveAccountKey(instanceUrl: server.baseURLString, userId: "usr_alice")

    // Stage a real sync conflict with local & server files on disk.
    let localStage = harness.tempDir.appendingPathComponent("local-draft.md")
    let serverStage = harness.tempDir.appendingPathComponent("server-copy.md")
    try Data("my local edits".utf8).write(to: localStage)
    try Data("server edits".utf8).write(to: serverStage)

    let staged = try harness.services.conflictHandoffStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: "cnf_budget",
        instanceUrl: server.baseURLString,
        userId: "usr_alice",
        conflictKind: .versionConflict,
        mutationKind: .fileEdit,
        itemId: "itm_1",
        itemKind: .file,
        itemName: "budget.md",
        itemPath: "Finance/budget.md",
        parentId: nil,
        mimeType: "text/markdown",
        idempotencyKey: "idk_budget",
        createdAt: "2026-01-01T00:04:00Z",
        localSourceURL: localStage,
        localModifiedAt: "2026-01-01T00:04:00Z",
        localDeviceName: "MacBook Pro",
        serverSourceURL: serverStage,
        serverWriteEtag: "\"etag-server-2\"",
        serverModifiedAt: "2026-01-01T00:03:00Z",
        serverLastModifiedDeviceName: "Workstation",
        serverLastModifiedSource: "web"
      )
    )

    // Also stage a Share-Link Trash-impact hold.
    try harness.services.trashHoldStore.upsertHold(
      TrashImpactHoldRecord(
        holdId: "hold_shared",
        itemId: "itm_shared",
        itemKind: .file,
        itemName: "shared.pdf",
        itemPath: "shared.pdf",
        expectedWriteEtag: "\"etag-s1\"",
        activeShareLinks: [
          TrashImpactShareLinkSummary(shareId: "shr_active_1", label: "Public Link", itemId: "itm_shared"),
        ],
        affectedShareCount: 1,
        createdAt: "2026-01-01T00:05:00Z",
        updatedAt: "2026-01-01T00:05:00Z"
      ),
      account: account
    )

    // 1. `conflicts list --json` returns both sync conflict and trash hold.
    let listCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["conflicts", "list", "--json"],
      services: harness.services
    )
    XCTAssertEqual(listCode, 0)
    let listOut = try harness.decodeStdoutJSON(CLIConflictsListJSON.self)
    XCTAssertEqual(listOut.conflicts.map(\.id), [staged.envelope.conflictId, "hold_shared"])

    // 2. `conflicts show <id> --json` + missing ID -> exit 6.
    harness.io.reset()
    let showCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["conflicts", "show", staged.envelope.conflictId, "--json"],
      services: harness.services
    )
    XCTAssertEqual(showCode, 0)
    let shown = try harness.decodeStdoutJSON(CLIConflictItemJSON.self)
    XCTAssertEqual(shown.syncConflict?.serverLastModifiedDeviceName, "Workstation")

    harness.io.reset()
    let missingCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["conflicts", "show", "cnf_missing", "--json"],
      services: harness.services
    )
    XCTAssertEqual(missingCode, OutpostDriveCLIExitCode.notFound.rawValue)

    // 3. `conflicts open <id> --mine` and `--server`.
    harness.io.reset()
    let openMineCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["conflicts", "open", staged.envelope.conflictId, "--mine", "--json"],
      services: harness.services
    )
    XCTAssertEqual(openMineCode, 0)
    let openMine = try harness.decodeStdoutJSON(CLIConflictOpenJSON.self)
    XCTAssertEqual(openMine.side, .mine)
    XCTAssertTrue(openMine.opened)

    harness.io.reset()
    let openServerCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["conflicts", "open", staged.envelope.conflictId, "--server", "--json"],
      services: harness.services
    )
    XCTAssertEqual(openServerCode, 0)
    let openServer = try harness.decodeStdoutJSON(CLIConflictOpenJSON.self)
    XCTAssertEqual(openServer.side, .server)
    XCTAssertEqual(harness.fileOpener.openedPaths.count, 2)

    // 4. `conflicts resolve <id> --keep-both --json` uploads conflict copy & writes intent.
    harness.io.reset()
    let keepBothCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["conflicts", "resolve", staged.envelope.conflictId, "--keep-both", "--json"],
      services: harness.services
    )
    XCTAssertEqual(keepBothCode, 0)
    let resolvedBoth = try harness.decodeStdoutJSON(CLIConflictResolveJSON.self)
    XCTAssertEqual(resolvedBoth.resolvedCount, 1)
    XCTAssertEqual(resolvedBoth.action, .keepBoth)
    XCTAssertNotNil(resolvedBoth.resolved.first?.conflictCopyFilename)

    // 5. `conflicts resolve hold_shared --confirm-trash --json` trashes & clears hold.
    harness.io.reset()
    let confirmTrashCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["conflicts", "resolve", "hold_shared", "--confirm-trash", "--json"],
      services: harness.services
    )
    XCTAssertEqual(confirmTrashCode, 0)
    let resolvedTrash = try harness.decodeStdoutJSON(CLIConflictResolveJSON.self)
    XCTAssertEqual(resolvedTrash.resolvedCount, 1)
    XCTAssertTrue(harness.services.trashHoldStore.allHolds().isEmpty)

    // 6. Stage a new Trash hold and resolve with `--all --keep-file --json`.
    try harness.services.trashHoldStore.upsertHold(
      TrashImpactHoldRecord(
        holdId: "hold_keep",
        itemId: "itm_shared",
        itemKind: .file,
        itemName: "shared.pdf",
        itemPath: "shared.pdf",
        expectedWriteEtag: "\"etag-s1\"",
        activeShareLinks: [],
        affectedShareCount: 1,
        createdAt: "2026-01-01T00:07:00Z",
        updatedAt: "2026-01-01T00:07:00Z"
      ),
      account: account
    )
    harness.io.reset()
    let bulkKeepCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["conflicts", "resolve", "--all", "--keep-file", "--json"],
      services: harness.services
    )
    XCTAssertEqual(bulkKeepCode, 0)
    let bulkKeep = try harness.decodeStdoutJSON(CLIConflictResolveJSON.self)
    XCTAssertEqual(bulkKeep.resolvedCount, 1)
    XCTAssertTrue(harness.services.trashHoldStore.allHolds().isEmpty)
  }

  func testShareCreateWithPasswordStdinExpiresCopyListArchivedAndRevoke() async throws {
    final class Capture: @unchecked Sendable {
      let lock = NSLock()
      var createBody: [String: Any]?
      var listLifecycles: [String] = []
      var revokedPaths: [String] = []
    }
    let capture = Capture()

    let server = try CLITestHTTPServer { req in
      if req.method == "POST", req.path == "/api/v1/shares" {
        let obj = req.jsonObject()
        capture.lock.withLock { capture.createBody = obj }
        return .json(status: 201, object: [
          "id": "shr_100",
          "item_id": obj?["item_id"] ?? "itm_spec",
          "item_name": "spec.md",
          "item_path": "Docs/spec.md",
          "label": obj?["label"] ?? "",
          "permission": "read",
          "status": "active",
          "url": "/s/secret-tok-100",
          "can_copy": true,
          "password_protected": obj?["password"] != nil,
          "can_reveal_password": false,
          "expires_at": obj?["expires_at"] ?? NSNull(),
          "created_at": "2026-01-01T00:00:00Z",
          "updated_at": "2026-01-01T00:00:00Z",
        ])
      }
      if req.method == "GET", req.path == "/api/v1/shares" {
        let lifecycle = req.queryItems["lifecycle"] ?? ""
        capture.lock.withLock { capture.listLifecycles.append(lifecycle) }
        return .json(object: [
          "items": [
            [
              "id": lifecycle == "archived" ? "shr_old" : "shr_100",
              "item_id": "itm_spec",
              "item_name": "spec.md",
              "item_path": "Docs/spec.md",
              "label": "Review",
              "permission": "read",
              "status": lifecycle == "archived" ? "revoked" : "active",
              "url": "/s/secret-tok-100",
              "can_copy": lifecycle != "archived",
              "password_protected": true,
              "can_reveal_password": false,
              "created_at": "2026-01-01T00:00:00Z",
              "updated_at": "2026-01-01T00:00:00Z",
            ],
          ],
          "has_more": false,
        ])
      }
      if req.method == "DELETE", req.path.hasPrefix("/api/v1/shares/") {
        capture.lock.withLock { capture.revokedPaths.append(req.path) }
        if req.path.hasSuffix("/shr_missing") {
          return .json(status: 404, object: ["message": "share not found"])
        }
        return .empty(status: 204)
      }
      return .json(status: 404, object: ["message": "not found"])
    }
    defer { server.stop() }

    let harness = try await CLITestHarness.make(
      instanceUrl: server.baseURLString,
      stdinLines: ["hunter2-secret\n"]
    )
    defer { harness.cleanup() }

    harness.services.fileProviderStateStore.saveCachedItem(
      CachedDriveItemRecord(
        id: "itm_spec",
        name: "spec.md",
        parentId: nil,
        isFolder: false,
        path: "Docs/spec.md",
        updatedAt: "2026-01-01T00:00:00Z"
      )
    )

    // 1. `share create` with --expires 24h, --password-stdin, --label, --copy, --json.
    let createCode = await OutpostDriveCLIRunner.runAsync(
      arguments: [
        "share", "create", "Docs/spec.md",
        "--expires", "24h",
        "--password-stdin",
        "--label", "Review",
        "--copy",
        "--json",
      ],
      services: harness.services
    )
    XCTAssertEqual(createCode, 0)
    let created = try harness.decodeStdoutJSON(CLIShareCreateJSON.self)
    XCTAssertEqual(created.share.id, "shr_100")
    XCTAssertTrue(created.share.passwordProtected)
    XCTAssertEqual(created.copyableURL, "\(server.baseURLString)/s/secret-tok-100")
    XCTAssertTrue(created.copied)
    XCTAssertEqual(harness.pasteboard.copiedStrings, ["\(server.baseURLString)/s/secret-tok-100"])

    let sentBody = capture.lock.withLock { capture.createBody }
    XCTAssertEqual(sentBody?["password"] as? String, "hunter2-secret")
    XCTAssertEqual(sentBody?["expires_at"] as? String, "2026-01-02T00:00:00Z")
    XCTAssertEqual(sentBody?["label"] as? String, "Review")

    // 2. `share list` and `share list --archived`.
    harness.io.reset()
    let listCode = await OutpostDriveCLIRunner.runAsync(arguments: ["share", "list", "--json"], services: harness.services)
    XCTAssertEqual(listCode, 0)
    let currentList = try harness.decodeStdoutJSON(CLIShareListJSON.self)
    XCTAssertEqual(currentList.lifecycle, .current)
    XCTAssertEqual(currentList.shares.map(\.id), ["shr_100"])

    harness.io.reset()
    let archivedCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["share", "list", "--archived", "--json"],
      services: harness.services
    )
    XCTAssertEqual(archivedCode, 0)
    let archivedList = try harness.decodeStdoutJSON(CLIShareListJSON.self)
    XCTAssertEqual(archivedList.lifecycle, .archived)
    XCTAssertEqual(archivedList.shares.map(\.id), ["shr_old"])

    // 3. `share revoke` + 404 -> exit 6.
    harness.io.reset()
    let revokeCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["share", "revoke", "shr_100", "--json"],
      services: harness.services
    )
    XCTAssertEqual(revokeCode, 0)
    let revoked = try harness.decodeStdoutJSON(CLIShareRevokeJSON.self)
    XCTAssertEqual(revoked.shareId, "shr_100")
    XCTAssertTrue(revoked.revoked)

    harness.io.reset()
    let missingCode = await OutpostDriveCLIRunner.runAsync(
      arguments: ["share", "revoke", "shr_missing", "--json"],
      services: harness.services
    )
    XCTAssertEqual(missingCode, OutpostDriveCLIExitCode.notFound.rawValue)
  }
}
