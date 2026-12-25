import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest
@testable import OutpostDriveFileProviderAdapter

final class OutpostDriveErrorMappingTests: XCTestCase {
  func testFilenameCollisionUsesFileProviderErrorForCollisionWithFullItemMetadata() {
    let existingMeta = FileProviderItemMetadata.fromDriveItem(
      FileProviderDriveItem(
        id: "existing-file-42",
        parentId: "folder-docs",
        name: "Budget.xlsx",
        kind: "file",
        sizeBytes: 12345,
        modifiedAt: "2026-12-24T12:00:00Z",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        writeETag: "\"etag-budget-9\""
      ),
      writeEnabled: true
    )

    let mapped = OutpostDriveErrorMapper.toNSError(
      FileProviderError.filenameCollision(existingName: "Budget.xlsx", existingItem: existingMeta),
      contentPolicyForItem: { itemId in
        itemId == "existing-file-42" ? .downloadEagerlyAndKeepDownloaded : .inherited
      }
    )

    XCTAssertEqual(mapped.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(mapped.code, NSFileProviderError.filenameCollision.rawValue)

    guard let collidingItem = mapped.userInfo[NSFileProviderErrorItemKey] as? NSFileProviderItem else {
      XCTFail("Expected NSFileProviderErrorItemKey with full colliding NSFileProviderItem")
      return
    }
    XCTAssertEqual(collidingItem.itemIdentifier.rawValue, "existing-file-42")
    XCTAssertEqual(collidingItem.parentItemIdentifier.rawValue, "folder-docs")
    XCTAssertEqual(collidingItem.filename, "Budget.xlsx")
    XCTAssertEqual(collidingItem.documentSize??.int64Value, 12345)
    XCTAssertEqual(
      FileProviderItemMetadata.extractWriteETag(fromContentVersion: collidingItem.itemVersion?.contentVersion),
      "\"etag-budget-9\""
    )
    XCTAssertEqual(collidingItem.contentPolicy, .downloadEagerlyAndKeepDownloaded)
  }

  func testActiveShareLinkHoldUsesRejectedDeletionWithExistingItem() {
    let existingMeta = FileProviderItemMetadata.fromDriveItem(
      FileProviderDriveItem(
        id: "shared-doc",
        parentId: nil,
        name: "Shared.pdf",
        kind: "file",
        sizeBytes: 4096,
        writeETag: "\"etag-shared\""
      ),
      writeEnabled: true
    )

    let mapped = OutpostDriveErrorMapper.toNSError(
      FileProviderError.activeShareLinkHold(activeShareCount: 2, holdId: "hold-1", existingItem: existingMeta)
    )
    XCTAssertEqual(mapped.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(mapped.code, NSFileProviderError.deletionRejected.rawValue)
    let rejectedItem = mapped.userInfo[NSFileProviderErrorItemKey] as? NSFileProviderItem
    XCTAssertEqual(rejectedItem?.itemIdentifier.rawValue, "shared-doc")
    XCTAssertEqual(rejectedItem?.filename, "Shared.pdf")
  }

  func testQuotaPermanent4xxVersionNoLongerAvailableAndCancellationMappings() {
    // 413 / 507 -> insufficientQuota
    let quotaErr = OutpostDriveErrorMapper.toNSError(FileProviderError.insufficientQuota("Quota exceeded"))
    XCTAssertEqual(quotaErr.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(quotaErr.code, NSFileProviderError.insufficientQuota.rawValue)

    let http507 = OutpostDriveErrorMapper.toNSError(
      FileProviderError.httpError(statusCode: 507, code: "insufficient_storage", message: "Full")
    )
    XCTAssertEqual(http507.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(http507.code, NSFileProviderError.insufficientQuota.rawValue)

    let http413 = OutpostDriveErrorMapper.toNSError(
      FileProviderError.httpError(statusCode: 413, code: "quota_exceeded", message: "Over quota")
    )
    XCTAssertEqual(http413.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(http413.code, NSFileProviderError.insufficientQuota.rawValue)

    // Permanent 4xx -> cannotSynchronize
    for err in [
      FileProviderError.cannotSynchronize(reason: "Rejected", conflictId: nil),
      FileProviderError.invalidName("Contains NUL"),
      FileProviderError.invalidOperation("Unsupported"),
      FileProviderError.httpError(statusCode: 400, code: "bad_request", message: "Bad request"),
      FileProviderError.httpError(statusCode: 403, code: "forbidden", message: "Forbidden"),
      FileProviderError.httpError(statusCode: 422, code: "unprocessable", message: "Unprocessable"),
      FileProviderError.appTooOld(minProtocolRevision: 2, serverVersion: "2.0.0", message: "Update required"),
      FileProviderError.jobFailed("Storage job failed permanently"),
    ] {
      let mapped = OutpostDriveErrorMapper.toNSError(err)
      XCTAssertEqual(mapped.domain, NSFileProviderErrorDomain)
      XCTAssertEqual(mapped.code, NSFileProviderError.cannotSynchronize.rawValue, "Expected cannotSynchronize for \(err)")
    }

    // strictVersioning mismatch -> versionNoLongerAvailable
    let versionErr = OutpostDriveErrorMapper.toNSError(FileProviderError.versionNoLongerAvailable(currentETag: "\"v2\""))
    XCTAssertEqual(versionErr.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(versionErr.code, NSFileProviderError.versionNoLongerAvailable.rawValue)

    // Transient / offline errors -> serverUnreachable
    let transientErr = OutpostDriveErrorMapper.toNSError(
      FileProviderError.httpError(statusCode: 503, code: nil, message: "Busy")
    )
    XCTAssertEqual(transientErr.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(transientErr.code, NSFileProviderError.serverUnreachable.rawValue)

    let offlineURLErr = OutpostDriveErrorMapper.toNSError(URLError(.notConnectedToInternet))
    XCTAssertEqual(offlineURLErr.domain, NSFileProviderErrorDomain)
    XCTAssertEqual(offlineURLErr.code, NSFileProviderError.serverUnreachable.rawValue)

    // Cancellation -> CocoaError(.userCancelled)
    let cancelledURL = OutpostDriveErrorMapper.toNSError(URLError(.cancelled))
    XCTAssertEqual(cancelledURL.domain, NSCocoaErrorDomain)
    XCTAssertEqual(cancelledURL.code, NSUserCancelledError)
  }

  func testDriveServiceValidatorRejectsMobileProfileAndUnavailableUploader() throws {
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-validator-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let authDrive = makeAuthStore(root: tempDir.appendingPathComponent("drive", isDirectory: true), profile: .drive)
    let stateDrive = FileProviderStateStore(rootDirectoryURL: tempDir.appendingPathComponent("state-drive", isDirectory: true))

    // Rejects UnavailableFileProviderUploader even in .drive mode.
    let badUploaderService = FileProviderService(
      authStore: authDrive,
      stateStore: stateDrive,
      backgroundUploader: UnavailableFileProviderUploader(),
      profile: .drive
    )
    XCTAssertThrowsError(try OutpostDriveServiceValidator.validate(badUploaderService)) { error in
      XCTAssertEqual(error as? OutpostDriveAdapterConfigurationError, .unavailableUploaderNotAllowed)
    }

    // Rejects .mobile profile even with StreamingTusFileProviderUploader.
    let authMobile = makeAuthStore(root: tempDir.appendingPathComponent("mobile", isDirectory: true), profile: .mobile)
    let goodUploader = StreamingTusFileProviderUploader(
      tokenProvider: AuthStoreStreamingTusTokenProvider(authStore: authDrive)
    )
    let wrongProfileService = FileProviderService(
      authStore: authMobile,
      stateStore: stateDrive,
      backgroundUploader: goodUploader,
      profile: .mobile
    )
    XCTAssertThrowsError(try OutpostDriveServiceValidator.validate(wrongProfileService)) { error in
      XCTAssertEqual(
        error as? OutpostDriveAdapterConfigurationError,
        .invalidProfile(expected: .drive, actual: .mobile)
      )
    }

    // Accepts .drive + StreamingTusFileProviderUploader.
    let validService = FileProviderService(
      authStore: authDrive,
      stateStore: stateDrive,
      backgroundUploader: goodUploader,
      profile: .drive
    )
    XCTAssertNoThrow(try OutpostDriveServiceValidator.validate(validService))
  }

  private func makeAuthStore(root: URL, profile: OutpostClientProfile) -> OutpostAuthStoreCore {
    let authDir = root.appendingPathComponent("outpost-auth-store", isDirectory: true)
    return OutpostAuthStoreCore(
      profile: profile,
      lock: AppGroupFileLock(directoryURL: authDir),
      credentialStorage: AdapterTestCredentialStorage(),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: authDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: authDir),
      sharedMetadataStorage: FileSharedMetadataStorage(
        directoryURL: root.appendingPathComponent(FileSharedMetadataStorage.directoryName, isDirectory: true)
      ),
      pendingRevocationStorage: FilePendingRevocationMarkerStorage(directoryURL: authDir),
      appGroupDirectoryURL: authDir
    )
  }
}

final class AdapterTestCredentialStorage: CredentialStorage, @unchecked Sendable {
  private let lock = NSLock()
  var result: CredentialReadResult = .empty

  func read() -> CredentialReadResult {
    lock.withLock { result }
  }

  func save(_ record: AuthCredentialRecord) throws {
    lock.withLock { result = .ok(record) }
  }

  func clear() throws {
    lock.withLock { result = .empty }
  }
}
