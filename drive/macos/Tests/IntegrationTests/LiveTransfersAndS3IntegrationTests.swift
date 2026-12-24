import CryptoKit
import FileProvider
import Foundation
import OutpostDriveFileProviderAdapter
import OutpostDriveMacCore
import OutpostFileProviderCore
import UniformTypeIdentifiers
import XCTest

final class LiveTransfersAndS3IntegrationTests: XCTestCase {
  func testLargeTusStreamingUploadAndAlignedRangePartialDownloads() async throws {
    let outpostBin = try LiveOutpostBinaryResolver.resolveBinaryPath(envVar: "OUTPOST_BIN")
    let server = try await LiveOutpostServer.start(outpostBinaryPath: outpostBin)
    defer { server.stop() }
    let admin = try await server.setupAdminUser()

    let stack = try LiveMacDriveClientStack(caCertURL: server.pki.caCertURL)
    defer { stack.cleanup() }
    _ = try await stack.signInViaLoopbackPKCE(server: server, adminSession: admin)

    // 1. Create a > 5 MiB deterministic payload (5.5 MiB) to trigger pure-Swift streaming `tus` v1.0 upload.
    let totalBytes = 5 * 1024 * 1024 + 512 * 1024 // 5.5 MiB (> 5 MiB simple upload threshold)
    var payload = Data(count: totalBytes)
    payload.withUnsafeMutableBytes { raw in
      let buf = raw.bindMemory(to: UInt8.self)
      for i in 0..<totalBytes {
        buf[i] = UInt8((i * 31 + (i >> 8)) & 0xFF)
      }
    }
    let expectedSHA256 = SHA256.hash(data: payload).map { String(format: "%02x", $0) }.joined()
    let localUploadURL = stack.rootDir.appendingPathComponent("large-5.5mb.bin")
    try payload.write(to: localUploadURL)

    let template = IntegrationStubFileProviderItem(
      parentIdentifier: .rootContainer,
      filename: "large-5.5mb.bin",
      contentType: .data,
      documentSize: Int64(totalBytes)
    )
    let created = try await stack.adapter.createItemAsync(
      template: template,
      fields: [.filename, .contents, .contentModificationDate],
      contents: localUploadURL
    )
    let createdItem = try XCTUnwrap(created.item)
    let createdVersion = try XCTUnwrap(createdItem.itemVersion)
    let itemId = createdItem.itemIdentifier.rawValue
    XCTAssertEqual(createdItem.filename, "large-5.5mb.bin")
    XCTAssertEqual((createdItem.documentSize ?? nil)?.intValue, totalBytes)
    XCTAssertGreaterThan(created.progress.completedUnitCount, 0)
    // Prove the > 5 MiB upload actually took the pure-Swift streaming tus v1.0 path!
    let tusReqs = stack.tusUploader.snapshotRequests()
    XCTAssertEqual(tusReqs.count, 1, "Expected >5 MiB upload to invoke StreamingTusFileProviderUploader")
    XCTAssertEqual(tusReqs.first?.fileName, "large-5.5mb.bin")

    // Verify byte-for-byte SHA-256 round-trip on the live server.
    let (serverBytes, serverResp) = try await server.webDownloadItem(itemId: itemId, session: admin)
    XCTAssertEqual(serverBytes.count, totalBytes)
    let serverSHA256 = SHA256.hash(data: serverBytes).map { String(format: "%02x", $0) }.joined()
    XCTAssertEqual(serverSHA256, expectedSHA256)
    XCTAssertNotNil(serverResp.value(forHTTPHeaderField: "X-Outpost-Write-ETag"))

    // 2. Aligned HTTP Range partial download (`206 Partial Content`) on `/download`.
    let partial1 = try await stack.adapter.fetchPartialContentsAsync(
      identifier: createdItem.itemIdentifier,
      version: createdVersion,
      minimalRange: NSRange(location: 4096 + 17, length: 8192),
      aligningTo: 4096,
      options: [.strictVersioning]
    )
    defer { try? FileManager.default.removeItem(at: partial1.url) }
    XCTAssertEqual(partial1.retrievedRange.location % 4096, 0, "Retrieved range must be aligned to 4096")
    XCTAssertLessThan(partial1.retrievedRange.length, totalBytes, "Partial Range response must return strictly fewer bytes than full file")
    XCTAssertLessThanOrEqual(partial1.retrievedRange.location, 4096 + 17)
    XCTAssertGreaterThanOrEqual(
      partial1.retrievedRange.location + partial1.retrievedRange.length,
      4096 + 17 + 8192
    )
    let dl1 = try XCTUnwrap(stack.httpClient.snapshotDownloads().last)
    XCTAssertEqual(dl1.statusCode, 206, "First Range download must receive HTTP 206 Partial Content")
    XCTAssertNotNil(dl1.requestHeaders["Range"])

    let partial1Data = try Data(contentsOf: partial1.url)
    XCTAssertEqual(partial1Data.count, partial1.retrievedRange.location + partial1.retrievedRange.length)
    let partial1Slice = partial1Data.subdata(
      in: partial1.retrievedRange.location..<(partial1.retrievedRange.location + partial1.retrievedRange.length)
    )
    let expectedSlice = payload.subdata(
      in: partial1.retrievedRange.location..<(partial1.retrievedRange.location + partial1.retrievedRange.length)
    )
    XCTAssertEqual(partial1Slice, expectedSlice)

    // Second aligned Range fetch hits the cached `contentETag` (`If-Range`) and still returns `206`.
    let partial2 = try await stack.adapter.fetchPartialContentsAsync(
      identifier: createdItem.itemIdentifier,
      version: createdVersion,
      minimalRange: NSRange(location: 1024 * 1024, length: 16384),
      aligningTo: 4096,
      options: [.strictVersioning]
    )
    defer { try? FileManager.default.removeItem(at: partial2.url) }
    let dl2 = try XCTUnwrap(stack.httpClient.snapshotDownloads().last)
    XCTAssertEqual(dl2.statusCode, 206, "Second Range download must receive HTTP 206 Partial Content")
    XCTAssertNotNil(dl2.requestHeaders["If-Range"], "Second Range fetch must forward cached content ETag in If-Range")
    XCTAssertLessThan(partial2.retrievedRange.length, totalBytes)
    let partial2Data = try Data(contentsOf: partial2.url)
    XCTAssertEqual(partial2Data.count, partial2.retrievedRange.location + partial2.retrievedRange.length)
    let partial2Slice = partial2Data.subdata(
      in: partial2.retrievedRange.location..<(partial2.retrievedRange.location + partial2.retrievedRange.length)
    )
    XCTAssertEqual(
      partial2Slice,
      payload.subdata(in: partial2.retrievedRange.location..<(partial2.retrievedRange.location + partial2.retrievedRange.length))
    )

    // 3. Modify the file remotely so its `X-Outpost-Write-ETag` and `ETag` change:
    //    - With `.strictVersioning`: `X-Outpost-Write-ETag` mismatch MUST fail with `versionNoLongerAvailable`!
    //    - Without `.strictVersioning` (and stale cached `If-Range`): server returns `200 OK` full content and
    //      `fetchPartialContents` handles the `200` fallback cleanly!
    let updatedPayload = Data(repeating: 0xAB, count: 16384)
    _ = try await server.webReplaceFile(
      itemId: itemId,
      name: "large-5.5mb.bin",
      parentId: nil,
      contents: updatedPayload,
      session: admin
    )

    // 3a. Strict versioning -> `versionNoLongerAvailable` on `X-Outpost-Write-ETag` mismatch.
    do {
      _ = try await stack.adapter.fetchPartialContentsAsync(
        identifier: createdItem.itemIdentifier,
        version: createdVersion, // stale version!
        minimalRange: NSRange(location: 0, length: 4096),
        aligningTo: 4096,
        options: [.strictVersioning]
      )
      XCTFail("Expected versionNoLongerAvailable when X-Outpost-Write-ETag mismatches under strictVersioning")
    } catch let nsErr as NSError {
      XCTAssertEqual(nsErr.domain, NSFileProviderErrorDomain)
      XCTAssertEqual(nsErr.code, NSFileProviderError.versionNoLongerAvailable.rawValue)
    }

    // 3b. Non-strict `If-Range` mismatch against `/download` returns `200 OK` full-file fallback cleanly.
    let staleDownloadDest = stack.rootDir.appendingPathComponent("partial-200-fallback.bin")
    defer { try? FileManager.default.removeItem(at: staleDownloadDest) }
    let fallbackOutcome = try stack.fileProviderService.fetchPartialContents(
      itemIdentifier: itemId,
      requestedRange: FileProviderByteRange(location: 0, length: 4096),
      minimalRange: FileProviderByteRange(location: 0, length: 4096),
      aligningTo: 4096,
      expectedWriteETag: nil,
      ifRangeETag: "\"stale-content-etag-forces-200\"",
      strictVersioning: false,
      destinationURL: staleDownloadDest
    )
    XCTAssertEqual(fallbackOutcome.retrievedRange.location, 0)
    XCTAssertEqual(fallbackOutcome.retrievedRange.length, Int64(updatedPayload.count))
    XCTAssertEqual(try Data(contentsOf: fallbackOutcome.fileURL), updatedPayload)
    let dlFallback = try XCTUnwrap(stack.httpClient.snapshotDownloads().last)
    XCTAssertEqual(dlFallback.statusCode, 200, "Stale If-Range fallback must observe real HTTP 200 OK from /download")
  }

  func testFakeS3Async202AcceptedRenameMoveAndTrashJobs() async throws {
    let outpostBin = try LiveOutpostBinaryResolver.resolveBinaryPath(envVar: "OUTPOST_BIN")
    let fakeS3Bin = try LiveOutpostBinaryResolver.resolveBinaryPath(envVar: "OUTPOST_FAKES3_BIN")
    let server = try await LiveOutpostServer.start(
      outpostBinaryPath: outpostBin,
      fakeS3BinaryPath: fakeS3Bin
    )
    defer { server.stop() }
    let admin = try await server.setupAdminUser()

    let stack = try LiveMacDriveClientStack(caCertURL: server.pki.caCertURL)
    defer { stack.cleanup() }
    _ = try await stack.signInViaLoopbackPKCE(server: server, adminSession: admin)

    // 1. Create folder + upload file on S3-backed Workspace.
    let destFolderTemplate = IntegrationStubFileProviderItem(
      parentIdentifier: .rootContainer,
      filename: "S3Archive",
      contentType: .folder
    )
    let destFolderRes = try await stack.adapter.createItemAsync(
      template: destFolderTemplate,
      fields: [.filename],
      contents: nil
    )
    let destFolder = try XCTUnwrap(destFolderRes.item)

    let sourceContents = Data("s3-202-async-job-content".utf8)
    let sourceURL = stack.rootDir.appendingPathComponent("s3-draft.txt")
    try sourceContents.write(to: sourceURL)
    let fileTemplate = IntegrationStubFileProviderItem(
      parentIdentifier: .rootContainer,
      filename: "s3-draft.txt",
      contentType: .plainText,
      documentSize: Int64(sourceContents.count)
    )
    let uploadedRes = try await stack.adapter.createItemAsync(
      template: fileTemplate,
      fields: [.filename, .contents],
      contents: sourceURL
    )
    let uploaded = try XCTUnwrap(uploadedRes.item)
    let uploadedVersion = try XCTUnwrap(uploaded.itemVersion)

    // 2. Rename on S3 backend (real `202 Accepted` async job -> polled to completion).
    let renamedStub = IntegrationStubFileProviderItem(
      identifier: uploaded.itemIdentifier.rawValue,
      parentIdentifier: .rootContainer,
      filename: "s3-renamed.txt",
      contentType: .plainText,
      documentSize: Int64(sourceContents.count),
      contentVersion: uploadedVersion.contentVersion,
      metadataVersion: uploadedVersion.metadataVersion
    )
    let renamedRes = try await stack.adapter.modifyItemAsync(
      item: renamedStub,
      baseVersion: uploadedVersion,
      changedFields: [.filename],
      contents: nil
    )
    let renamed = try XCTUnwrap(renamedRes.item)
    let renamedVersion = try XCTUnwrap(renamed.itemVersion)
    XCTAssertEqual(renamed.filename, "s3-renamed.txt")

    // 3. Move into `S3Archive/` on S3 backend (real `202 Accepted` async job -> polled to completion).
    let movedStub = IntegrationStubFileProviderItem(
      identifier: renamed.itemIdentifier.rawValue,
      parentIdentifier: destFolder.itemIdentifier,
      filename: "s3-renamed.txt",
      contentType: .plainText,
      documentSize: Int64(sourceContents.count),
      contentVersion: renamedVersion.contentVersion,
      metadataVersion: renamedVersion.metadataVersion
    )
    let movedRes = try await stack.adapter.modifyItemAsync(
      item: movedStub,
      baseVersion: renamedVersion,
      changedFields: [.parentItemIdentifier],
      contents: nil
    )
    let moved = try XCTUnwrap(movedRes.item)
    let movedVersion = try XCTUnwrap(moved.itemVersion)
    XCTAssertEqual(moved.parentItemIdentifier, destFolder.itemIdentifier)

    // Verify S3 content survived rename + move intact.
    let (downloadedBytes, _) = try await server.webDownloadItem(
      itemId: moved.itemIdentifier.rawValue,
      session: admin
    )
    XCTAssertEqual(downloadedBytes, sourceContents)

    // 4. Soft-Trash on S3 backend (real `202 Accepted` async job -> polled to completion).
    try await stack.adapter.deleteItemAsync(
      identifier: moved.itemIdentifier,
      baseVersion: movedVersion
    )

    let trashedItems = try await server.webListTrash(session: admin)
    XCTAssertTrue(
      trashedItems.contains { ($0["original_path"] as? String) == "S3Archive/s3-renamed.txt" },
      "Expected S3Archive/s3-renamed.txt in Drive Trash after S3 202 Trash job; trash=\(trashedItems)"
    )

    // Prove real S3 202 Accepted async jobs (with job_id) were returned and polled for rename, move, and trash!
    let exchanges = stack.httpClient.snapshotExchanges()
    let accepted202s = exchanges.filter { ex in
      guard ex.statusCode == 202,
            let json = try? JSONSerialization.jsonObject(with: ex.responseBody) as? [String: Any],
            let jobId = json["job_id"] as? String, !jobId.isEmpty else {
        return false
      }
      return true
    }
    XCTAssertTrue(
      accepted202s.contains { $0.method == "PATCH" && $0.path.hasPrefix("/api/v1/drive/items/") },
      "Expected HTTP 202 Accepted with job_id for S3 rename (PATCH /api/v1/drive/items/{id}); observed 202s=\(accepted202s.map { "\($0.method) \($0.path)" })"
    )
    XCTAssertTrue(
      accepted202s.contains { $0.path.contains("/items/move") || $0.path.contains("/transfer") },
      "Expected HTTP 202 Accepted with job_id for S3 move; observed 202s=\(accepted202s.map(\.path))"
    )
    XCTAssertTrue(
      accepted202s.contains { $0.path.hasSuffix("/drive/trash") },
      "Expected HTTP 202 Accepted with job_id for S3 trash; observed 202s=\(accepted202s.map(\.path))"
    )
    let jobPolls = exchanges.filter { $0.path.contains("/jobs/") && $0.statusCode == 200 }
    XCTAssertGreaterThanOrEqual(jobPolls.count, 3, "Expected live /jobs/{id} polls for rename, move, and trash")
  }
}
