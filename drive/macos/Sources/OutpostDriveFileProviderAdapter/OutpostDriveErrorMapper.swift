import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostFileProviderCore

public enum OutpostDriveAdapterConfigurationError: Error, Equatable, LocalizedError, Sendable {
  case invalidProfile(expected: OutpostClientProfile, actual: OutpostClientProfile)
  case unavailableUploaderNotAllowed

  public var errorDescription: String? {
    switch self {
    case .invalidProfile(let expected, let actual):
      return "OutpostDriveFileProviderAdapter requires profile '\(expected.rawValue)', got '\(actual.rawValue)'."
    case .unavailableUploaderNotAllowed:
      return "OutpostDriveFileProviderAdapter in .drive mode must never use UnavailableFileProviderUploader."
    }
  }
}

/// Validates construction invariants for the macOS `.drive` File Provider adapter so
/// `.drive` never runs with `.mobile` semantics or `UnavailableFileProviderUploader`.
public enum OutpostDriveServiceValidator {
  public static func validate(_ service: FileProviderService) throws {
    guard service.profile == .drive else {
      throw OutpostDriveAdapterConfigurationError.invalidProfile(
        expected: .drive,
        actual: service.profile
      )
    }
    guard !(service.backgroundUploader is UnavailableFileProviderUploader) else {
      throw OutpostDriveAdapterConfigurationError.unavailableUploaderNotAllowed
    }
  }
}

/// Canonical error translator mapping `OutpostFileProviderCore` errors and Foundation/URL
/// errors strictly into Apple's documented `NSFileProviderErrorDomain` / `NSCocoaErrorDomain`
/// error space.
public enum OutpostDriveErrorMapper {
  public static func toNSError(
    _ error: Error,
    contentPolicyForItem: ((String) -> NSFileProviderContentPolicy)? = nil,
    makeItem: ((FileProviderItemMetadata) -> OutpostDriveFileProviderItem)? = nil
  ) -> NSError {
    if let urlError = error as? URLError, urlError.code == .cancelled {
      return CocoaError(.userCancelled) as NSError
    }
    let nsRaw = error as NSError
    if nsRaw.domain == NSCocoaErrorDomain && nsRaw.code == NSUserCancelledError {
      return nsRaw
    }

    let buildItem: (FileProviderItemMetadata) -> OutpostDriveFileProviderItem = { meta in
      if let makeItem {
        return makeItem(meta)
      }
      let policy = contentPolicyForItem?(meta.itemIdentifier)
        ?? (meta.itemIdentifier == FileProviderConstants.rootIdentifier ? .downloadLazily : .inherited)
      return OutpostDriveFileProviderItem(metadata: meta, contentPolicy: policy)
    }

    if let fpError = error as? FileProviderError {
      let message = fpError.localizedDescription
      switch fpError {
      case .notAuthenticated:
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.notAuthenticated.rawValue,
          userInfo: [NSLocalizedDescriptionKey: message]
        )

      case .readOnlyServer:
        return NSError(
          domain: NSCocoaErrorDomain,
          code: NSFileWriteNoPermissionError,
          userInfo: [NSLocalizedDescriptionKey: message]
        )

      case .activeShareLinkHold(_, _, let existingItem):
        if let existingItem {
          return NSError.fileProviderErrorForRejectedDeletion(of: buildItem(existingItem))
        }
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.cannotSynchronize.rawValue,
          userInfo: [NSLocalizedDescriptionKey: message]
        )

      case .offlineMutationNotSupported, .serverUnreachable:
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.serverUnreachable.rawValue,
          userInfo: [NSLocalizedDescriptionKey: message]
        )

      case .noSuchItem(let itemId):
        if !itemId.isEmpty {
          let identifier: NSFileProviderItemIdentifier = itemId == FileProviderConstants.rootIdentifier
            ? .rootContainer
            : NSFileProviderItemIdentifier(itemId)
          return NSError.fileProviderErrorForNonExistentItem(withIdentifier: identifier)
        }
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.noSuchItem.rawValue,
          userInfo: [NSLocalizedDescriptionKey: message]
        )

      case .filenameCollision(_, let existingItem):
        if let existingItem {
          return NSError.fileProviderErrorForCollision(with: buildItem(existingItem))
        }
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.filenameCollision.rawValue,
          userInfo: [NSLocalizedDescriptionKey: message]
        )

      case .syncAnchorExpired:
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.syncAnchorExpired.rawValue,
          userInfo: [NSLocalizedDescriptionKey: message]
        )

      case .insufficientQuota:
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.insufficientQuota.rawValue,
          userInfo: [NSLocalizedDescriptionKey: message]
        )

      case .versionNoLongerAvailable:
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.versionNoLongerAvailable.rawValue,
          userInfo: [NSLocalizedDescriptionKey: message]
        )

      case .appTooOld, .cannotSynchronize, .versionConflict, .invalidName, .invalidOperation, .configurationError, .jobFailed:
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.cannotSynchronize.rawValue,
          userInfo: [NSLocalizedDescriptionKey: message]
        )

      case .httpError(let statusCode, let code, _):
        return mapRawHTTPError(statusCode: statusCode, code: code, message: message)

      case .localIOError:
        return NSError(
          domain: NSCocoaErrorDomain,
          code: NSFileReadUnknownError,
          userInfo: [NSLocalizedDescriptionKey: message]
        )
      }
    }

    if FileProviderInstanceURLResolver.isOfflineOrNetworkError(error) {
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.serverUnreachable.rawValue,
        userInfo: [NSLocalizedDescriptionKey: error.localizedDescription]
      )
    }

    if nsRaw.domain == NSFileProviderErrorDomain || nsRaw.domain == NSCocoaErrorDomain {
      return nsRaw
    }

    return NSError(
      domain: NSCocoaErrorDomain,
      code: NSXPCConnectionReplyInvalid,
      userInfo: [
        NSLocalizedDescriptionKey: error.localizedDescription,
        NSUnderlyingErrorKey: error,
      ]
    )
  }

  private static func mapRawHTTPError(
    statusCode: Int,
    code: String?,
    message: String
  ) -> NSError {
    switch statusCode {
    case 401:
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.notAuthenticated.rawValue,
        userInfo: [NSLocalizedDescriptionKey: message]
      )
    case 404:
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.noSuchItem.rawValue,
        userInfo: [NSLocalizedDescriptionKey: message]
      )
    case 410 where code == "sync_cursor_expired":
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.syncAnchorExpired.rawValue,
        userInfo: [NSLocalizedDescriptionKey: message]
      )
    case 413 where code != "body_too_large", 507:
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.insufficientQuota.rawValue,
        userInfo: [NSLocalizedDescriptionKey: message]
      )
    case 416:
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.versionNoLongerAvailable.rawValue,
        userInfo: [NSLocalizedDescriptionKey: message]
      )
    case 408, 429, 500...599:
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.serverUnreachable.rawValue,
        userInfo: [NSLocalizedDescriptionKey: message]
      )
    case 400...499:
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.cannotSynchronize.rawValue,
        userInfo: [NSLocalizedDescriptionKey: message]
      )
    default:
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.serverUnreachable.rawValue,
        userInfo: [NSLocalizedDescriptionKey: message]
      )
    }
  }
}
