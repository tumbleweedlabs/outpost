import FileProvider
import Foundation
import OutpostDriveFileProviderAdapter
import OutpostDriveMacCore
import OutpostFileProviderCore
import UniformTypeIdentifiers
import XCTest

final class LiveConflictsAndSharesIntegrationTests: XCTestCase {
  func test412ConflictSelfHealAndKeepMineKeepServerKeepBothResolutions() async throws {
    let outpostBin = try LiveOutpostBinaryResolver.resolveBinaryPath(envVar: "OUTPOST_BIN")
    let server = try await LiveOutpostServer.start(outpostBinaryPath: outpostBin)
    defer { server.stop() }
    let admin = try await server.setupAdminUser()

    let stack = try LiveMacDriveClientStack(
      caCertURL: server.pki.caCertURL,
      deviceName: "MacBook-Conflict-CI"
    )
    defer { stack.cleanup() }
    _ = try await stack.signInViaLoopbackPKCE(server: server, adminSession: admin, deviceName: "MacBook-Conflict-CI")

    // Helper to create a file via adapter and capture its initial item + stale baseVersion.
    func seedFile(name: String, initial: String) async throws -> NSFileProviderItem {
      let url = stack.rootDir.appendingPathComponent("seed-\(name)")
      let data = Data(initial.utf8)
      try data.write(to: url)
      let tpl = IntegrationStubFileProviderItem(
        parentIdentifier: .rootContainer,
        filename: name,
        contentType: .plainText,
        documentSize: Int64(data.count)
      )
      let res = try await stack.adapter.createItemAsync(
        template: tpl,
        fields: [.filename, .contents],
        contents: url
      )
      return try XCTUnwrap(res.item)
    }

    // --- 1. 412 self-heal when local bytes match the updated server version identically (same SHA-256) ---
    let selfHealItem = try await seedFile(name: "self-heal.md", initial: "v1-initial")
    let selfHealVersion = try XCTUnwrap(selfHealItem.itemVersion)
    let identicalPayload = Data("v2-identical-bytes".utf8)
    _ = try await server.webReplaceFile(
      itemId: selfHealItem.itemIdentifier.rawValue,
      name: "self-heal.md",
      contents: identicalPayload,
      session: admin
    )

    let localIdenticalURL = stack.rootDir.appendingPathComponent("local-identical.md")
    try identicalPayload.write(to: localIdenticalURL)
    let healed = try await stack.adapter.modifyItemAsync(
      item: selfHealItem,
      baseVersion: selfHealVersion, // stale ETag -> server returns 412, adapter self-heals!
      changedFields: [.contents],
      contents: localIdenticalURL
    )
    XCTAssertNotNil(healed.item)
    XCTAssertTrue(
      stack.conflictService.listConflicts().isEmpty,
      "Identical-SHA256 412 MUST self-heal cleanly with zero staged conflicts"
    )
    let (healedServerBytes, _) = try await server.webDownloadItem(
      itemId: selfHealItem.itemIdentifier.rawValue,
      session: admin
    )
    XCTAssertEqual(healedServerBytes, identicalPayload, "Self-healed file must retain exact identical bytes on server")

    // --- 2. Genuine 412 conflict -> Keep mine ---
    let mineItem = try await seedFile(name: "keep-mine.md", initial: "base-mine")
    let mineVersion = try XCTUnwrap(mineItem.itemVersion)
    _ = try await server.webReplaceFile(
      itemId: mineItem.itemIdentifier.rawValue,
      name: "keep-mine.md",
      contents: Data("remote-server-change".utf8),
      session: admin
    )
    let localMineURL = stack.rootDir.appendingPathComponent("local-mine.md")
    try Data("local-mac-wins".utf8).write(to: localMineURL)
    do {
      _ = try await stack.adapter.modifyItemAsync(
        item: mineItem,
        baseVersion: mineVersion,
        changedFields: [.contents],
        contents: localMineURL
      )
      XCTFail("Expected cannotSynchronize on genuine 412 conflict")
    } catch let nsErr as NSError {
      XCTAssertEqual(nsErr.domain, NSFileProviderErrorDomain)
      XCTAssertEqual(nsErr.code, NSFileProviderError.cannotSynchronize.rawValue)
    }

    let mineConflict = try XCTUnwrap(
      stack.conflictService.listConflicts().first { $0.itemId == mineItem.itemIdentifier.rawValue }
    )
    _ = try await stack.conflictService.resolve(id: mineConflict.id, action: .keepMine, by: .app)
    let (mineServerBytes, _) = try await server.webDownloadItem(itemId: mineItem.itemIdentifier.rawValue, session: admin)
    XCTAssertEqual(String(data: mineServerBytes, encoding: .utf8), "local-mac-wins")
    XCTAssertNil(stack.conflictService.conflict(id: mineConflict.id))

    // --- 3. Genuine 412 conflict -> Keep the server's ---
    let serverItem = try await seedFile(name: "keep-server.md", initial: "base-server")
    let serverVersion = try XCTUnwrap(serverItem.itemVersion)
    _ = try await server.webReplaceFile(
      itemId: serverItem.itemIdentifier.rawValue,
      name: "keep-server.md",
      contents: Data("server-authoritative-bytes".utf8),
      session: admin
    )
    let localServerLoseURL = stack.rootDir.appendingPathComponent("local-server-lose.md")
    try Data("local-discarded-bytes".utf8).write(to: localServerLoseURL)
    do {
      _ = try await stack.adapter.modifyItemAsync(
        item: serverItem,
        baseVersion: serverVersion,
        changedFields: [.contents],
        contents: localServerLoseURL
      )
      XCTFail("Expected cannotSynchronize on genuine 412 conflict")
    } catch let nsErr as NSError {
      XCTAssertEqual(nsErr.code, NSFileProviderError.cannotSynchronize.rawValue)
    }

    let serverConflict = try XCTUnwrap(
      stack.conflictService.listConflicts().first { $0.itemId == serverItem.itemIdentifier.rawValue }
    )
    _ = try await stack.conflictService.resolve(id: serverConflict.id, action: .keepServer, by: .app)
    // Verify conflict resolution intent signals `shouldFetchContent == true` to fileproviderd on next modifyItem!
    let nextModify = try await stack.adapter.modifyItemAsync(
      item: serverItem,
      baseVersion: serverVersion,
      changedFields: [.contents],
      contents: localServerLoseURL
    )
    XCTAssertTrue(nextModify.shouldFetch, "Keep the server's must return shouldFetchContent = true")
    let (serverBytesAfter, _) = try await server.webDownloadItem(itemId: serverItem.itemIdentifier.rawValue, session: admin)
    XCTAssertEqual(String(data: serverBytesAfter, encoding: .utf8), "server-authoritative-bytes")

    // --- 4. Genuine 412 conflict -> Keep both ---
    let bothItem = try await seedFile(name: "keep-both.md", initial: "base-both")
    let bothVersion = try XCTUnwrap(bothItem.itemVersion)
    _ = try await server.webReplaceFile(
      itemId: bothItem.itemIdentifier.rawValue,
      name: "keep-both.md",
      contents: Data("server-original-preserved".utf8),
      session: admin
    )
    let localBothURL = stack.rootDir.appendingPathComponent("local-both.md")
    try Data("local-conflict-copy-bytes".utf8).write(to: localBothURL)
    do {
      _ = try await stack.adapter.modifyItemAsync(
        item: bothItem,
        baseVersion: bothVersion,
        changedFields: [.contents],
        contents: localBothURL
      )
      XCTFail("Expected cannotSynchronize on genuine 412 conflict")
    } catch let nsErr as NSError {
      XCTAssertEqual(nsErr.code, NSFileProviderError.cannotSynchronize.rawValue)
    }

    let bothConflict = try XCTUnwrap(
      stack.conflictService.listConflicts().first { $0.itemId == bothItem.itemIdentifier.rawValue }
    )
    let bothResult = try await stack.conflictService.resolve(
      id: bothConflict.id,
      action: .keepBoth,
      by: .app,
      localDeviceName: "MacBook-Conflict-CI"
    )
    let conflictCopyName = try XCTUnwrap(bothResult.conflictCopyFilename)
    XCTAssertTrue(
      conflictCopyName.hasPrefix("keep-both (Conflict from "),
      "Unexpected conflict copy filename: \(conflictCopyName)"
    )
    XCTAssertTrue(
      conflictCopyName.hasSuffix(").md"),
      "Unexpected conflict copy filename extension: \(conflictCopyName)"
    )

    // Verify original file retains server bytes and new conflict copy has local bytes on live server!
    let (origBytes, _) = try await server.webDownloadItem(itemId: bothItem.itemIdentifier.rawValue, session: admin)
    XCTAssertEqual(String(data: origBytes, encoding: .utf8), "server-original-preserved")
    let rootItems = try await server.webListItems(session: admin)
    let copyEntry = try XCTUnwrap(rootItems.first { ($0["name"] as? String) == conflictCopyName })
    let copyId = try XCTUnwrap(copyEntry["id"] as? String)
    let (copyBytes, _) = try await server.webDownloadItem(itemId: copyId, session: admin)
    XCTAssertEqual(String(data: copyBytes, encoding: .utf8), "local-conflict-copy-bytes")
  }

  func testShareLinkCRUDAndShareLinkTrashImpactHolds() async throws {
    let outpostBin = try LiveOutpostBinaryResolver.resolveBinaryPath(envVar: "OUTPOST_BIN")
    let server = try await LiveOutpostServer.start(outpostBinaryPath: outpostBin)
    defer { server.stop() }
    let admin = try await server.setupAdminUser()

    let stack = try LiveMacDriveClientStack(caCertURL: server.pki.caCertURL)
    defer { stack.cleanup() }
    _ = try await stack.signInViaLoopbackPKCE(server: server, adminSession: admin)

    // Create two files: one for Share Link CRUD, one for Share-Link Trash-impact hold testing.
    let crudUpload = try await server.webUploadFile(
      name: "shared-doc.txt",
      contents: Data("public-share-payload".utf8),
      session: admin
    )
    let crudItemId = try XCTUnwrap(crudUpload["id"] as? String)

    // 1. Share Link CRUD: create -> list -> update -> revoke.
    let createdShare = try await stack.shareLinkService.createShareLink(
      CreateDriveShareLinkRequest(
        itemId: crudItemId,
        label: "Initial Label",
        idempotencyKey: UUID().uuidString.lowercased()
      )
    )
    XCTAssertEqual(createdShare.itemId, crudItemId)
    XCTAssertEqual(createdShare.label, "Initial Label")
    XCTAssertEqual(createdShare.status, .active)
    let shareURL = try XCTUnwrap(stack.shareLinkService.copyableURL(for: createdShare))
    XCTAssertTrue(shareURL.hasPrefix(server.baseURL))

    let listed = try await stack.shareLinkService.listShareLinks(lifecycle: .current, itemId: crudItemId)
    XCTAssertTrue(listed.contains { $0.id == createdShare.id })

    let updatedShare = try await stack.shareLinkService.updateShareLink(
      id: createdShare.id,
      UpdateDriveShareLinkRequest(label: "Renamed Share Label")
    )
    XCTAssertEqual(updatedShare.label, "Renamed Share Label")

    try await stack.shareLinkService.revokeShareLink(id: createdShare.id)
    let activeAfterRevoke = try await stack.shareLinkService.listShareLinks(lifecycle: .current, itemId: crudItemId)
    XCTAssertFalse(activeAfterRevoke.contains { $0.id == createdShare.id })
    let archivedAfterRevoke = try await stack.shareLinkService.listShareLinks(lifecycle: .archived, itemId: crudItemId)
    XCTAssertTrue(archivedAfterRevoke.contains { $0.id == createdShare.id && $0.status == .revoked })

    // 1b. Exercise real `.appex` Copy Share Link custom action against live server (proving
    //     Share Link creation + App Group handoff enqueue + companion wake URL).
    let actionErr: Error? = await withCheckedContinuation { cont in
      _ = stack.adapter.performAction(
        identifier: NSFileProviderExtensionActionIdentifier(stack.config.copyShareLinkActionIdentifier),
        onItemsWithIdentifiers: [NSFileProviderItemIdentifier(crudItemId)]
      ) { err in
        cont.resume(returning: err)
      }
    }
    XCTAssertNil(actionErr, "Copy Share Link custom action should succeed against live server")
    let enqueuedHandoffs = stack.shareLinkHandoffStore.load()?.records ?? []
    let createdHandoff = try XCTUnwrap(enqueuedHandoffs.first { $0.itemId == crudItemId })
    XCTAssertTrue(createdHandoff.shareUrl.hasPrefix(server.baseURL))
    XCTAssertTrue(
      stack.companionWaker.snapshotURLs().contains { $0.absoluteString.contains("handoff_id=\(createdHandoff.handoffId)") },
      "Expected companion wake URL referencing handoff_id=\(createdHandoff.handoffId)"
    )

    // 2. Share-Link Trash-impact holds: Keep file vs. Move to Trash & revoke Share Links.
    let holdURL = stack.rootDir.appendingPathComponent("shared-trash-test.txt")
    try Data("protected-by-share-link".utf8).write(to: holdURL)
    let holdTpl = IntegrationStubFileProviderItem(
      parentIdentifier: .rootContainer,
      filename: "shared-trash-test.txt",
      contentType: .plainText,
      documentSize: 23
    )
    let holdCreateRes = try await stack.adapter.createItemAsync(
      template: holdTpl,
      fields: [.filename, .contents],
      contents: holdURL
    )
    let holdItem = try XCTUnwrap(holdCreateRes.item)
    let holdItemVersion = try XCTUnwrap(holdItem.itemVersion)
    let holdItemId = holdItem.itemIdentifier.rawValue
    let holdShare = try await stack.shareLinkService.createShareLink(
      CreateDriveShareLinkRequest(
        itemId: holdItemId,
        label: "Client Review Link",
        idempotencyKey: UUID().uuidString.lowercased()
      )
    )

    // 2a. Attempting deleteItem while active Share Link exists MUST hold deletion (`deletionRejected`).
    do {
      try await stack.adapter.deleteItemAsync(
        identifier: holdItem.itemIdentifier,
        baseVersion: holdItemVersion
      )
      XCTFail("Expected deletionRejected Trash-impact hold when deleting item with active Share Link")
    } catch let nsErr as NSError {
      XCTAssertEqual(nsErr.domain, NSFileProviderErrorDomain)
      XCTAssertEqual(nsErr.code, NSFileProviderError.deletionRejected.rawValue)
    }

    let stagedHold = try XCTUnwrap(
      stack.trashHoldStore.hold(forItemId: holdItemId),
      "Expected TrashImpactHoldRecord written to trash-holds.json"
    )
    XCTAssertEqual(stagedHold.affectedShareCount, 1)
    XCTAssertTrue(stagedHold.activeShareLinks.contains { $0.shareId == holdShare.id })

    // 2b. Resolve with *Keep file* -> clears hold, keeps file & Share Link active on server!
    _ = try await stack.conflictService.resolve(
      id: stagedHold.holdId,
      action: .keepFile,
      by: .app
    )
    XCTAssertNil(stack.trashHoldStore.hold(forItemId: holdItemId))
    let serverItemAfterKeep = try await server.webGetItem(itemId: holdItemId, session: admin)
    XCTAssertNotNil(serverItemAfterKeep)
    let trashAfterKeep = try await server.webListTrash(session: admin)
    XCTAssertFalse(
      trashAfterKeep.contains { ($0["original_path"] as? String) == "shared-trash-test.txt" },
      "Item must NOT appear in Drive Trash after resolving hold with Keep file"
    )
    let stillActiveShares = try await stack.shareLinkService.listShareLinks(lifecycle: .current, itemId: holdItemId)
    XCTAssertTrue(stillActiveShares.contains { $0.id == holdShare.id && $0.status == .active })

    // 2c. Trigger deleteItem again -> resolve with *Move to Trash & revoke Share Links*!
    do {
      try await stack.adapter.deleteItemAsync(
        identifier: holdItem.itemIdentifier,
        baseVersion: holdItemVersion
      )
      XCTFail("Expected second Trash-impact hold")
    } catch let nsErr as NSError {
      XCTAssertEqual(nsErr.code, NSFileProviderError.deletionRejected.rawValue)
    }
    let stagedHold2 = try XCTUnwrap(stack.trashHoldStore.hold(forItemId: holdItemId))
    _ = try await stack.conflictService.resolve(
      id: stagedHold2.holdId,
      action: .confirmTrashAndRevokeShares,
      by: .app
    )
    XCTAssertNil(stack.trashHoldStore.hold(forItemId: holdItemId))

    // Confirm item is now in Trash and Share Link is revoked on the live server!
    let trashed = try await server.webListTrash(session: admin)
    XCTAssertTrue(
      trashed.contains { ($0["original_path"] as? String) == "shared-trash-test.txt" },
      "Expected shared-trash-test.txt in Drive Trash; trash=\(trashed)"
    )
    let sharesAfterConfirm = try await stack.shareLinkService.listShareLinks(lifecycle: .current, itemId: holdItemId)
    XCTAssertFalse(sharesAfterConfirm.contains { $0.id == holdShare.id })
  }
}
