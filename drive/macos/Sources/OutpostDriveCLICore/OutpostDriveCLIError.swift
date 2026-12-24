import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore

/// Predictable CLI exit codes matching Wave 1 (`drive/crates/outpost-drive-cli/src/error.rs`).
public enum OutpostDriveCLIExitCode: Int32, Codable, Equatable, Sendable {
  case success = 0
  case generalError = 1
  case invalidUsage = 2
  case serviceUnavailable = 3
  case blockedByGuard = 4
  case authRequired = 5
  case notFound = 6
  case protocolIncompatible = 7
}

/// Structured CLI error with stable machine-readable `code` and predictable `exitCode`.
public enum OutpostDriveCLIError: Error, Equatable, LocalizedError, Sendable {
  case invalidArgument(String)
  case serviceUnavailable(String)
  case blockedByGuard(code: String, message: String)
  case authRequired(code: String, message: String)
  case notFound(String)
  case protocolIncompatible(String)
  case ioError(String)
  case generalError(code: String, message: String)

  public var code: String {
    switch self {
    case .invalidArgument:
      return "invalid_argument"
    case .serviceUnavailable:
      return "service_unavailable"
    case .blockedByGuard(let code, _):
      return code
    case .authRequired(let code, _):
      return code
    case .notFound:
      return "not_found"
    case .protocolIncompatible:
      return "protocol_incompatible"
    case .ioError:
      return "io_error"
    case .generalError(let code, _):
      return code
    }
  }

  public var exitCode: OutpostDriveCLIExitCode {
    switch self {
    case .invalidArgument:
      return .invalidUsage
    case .serviceUnavailable:
      return .serviceUnavailable
    case .blockedByGuard:
      return .blockedByGuard
    case .authRequired:
      return .authRequired
    case .notFound:
      return .notFound
    case .protocolIncompatible:
      return .protocolIncompatible
    case .ioError, .generalError:
      return .generalError
    }
  }

  public var errorDescription: String? {
    switch self {
    case .invalidArgument(let msg),
         .serviceUnavailable(let msg),
         .blockedByGuard(_, let msg),
         .authRequired(_, let msg),
         .notFound(let msg),
         .protocolIncompatible(let msg),
         .ioError(let msg),
         .generalError(_, let msg):
      return msg
    }
  }

  /// Maps any `OutpostDriveMacCore` / `OutpostAuthStoreCore` / Foundation error into a
  /// structured `OutpostDriveCLIError` with predictable Wave 1 exit codes.
  public static func map(_ error: Error) -> OutpostDriveCLIError {
    if let cliErr = error as? OutpostDriveCLIError {
      return cliErr
    }
    if let ctrlErr = error as? DriveControlPlaneError {
      switch ctrlErr {
      case .signedOut:
        return .authRequired(code: "not_signed_in", message: ctrlErr.localizedDescription)
      case .accountLocked:
        return .authRequired(code: "account_locked", message: ctrlErr.localizedDescription)
      case .syncPaused:
        return .blockedByGuard(code: "sync_paused", message: ctrlErr.localizedDescription)
      case .pathNotFound:
        return .notFound(ctrlErr.localizedDescription)
      }
    }
    if let evictErr = error as? DriveEvictionError {
      switch evictErr {
      case .itemNotFound:
        return .notFound(evictErr.localizedDescription)
      case .unsyncedEdits:
        return .blockedByGuard(code: "blocked_by_pending_changes", message: evictErr.localizedDescription)
      case .fileInUse:
        return .blockedByGuard(code: "file_in_use", message: evictErr.localizedDescription)
      case .nonEvictable:
        return .blockedByGuard(code: "non_evictable", message: evictErr.localizedDescription)
      case .coveredByAvailableOfflineFolder:
        return .blockedByGuard(code: "covered_by_available_offline_folder", message: evictErr.localizedDescription)
      case .corruptedOfflineMarks:
        return .blockedByGuard(code: "corrupted_offline_marks", message: evictErr.localizedDescription)
      case .accountMismatchOfflineMarks:
        return .blockedByGuard(code: "account_mismatch_offline_marks", message: evictErr.localizedDescription)
      case .evictionFailed:
        return .generalError(code: "eviction_failed", message: evictErr.localizedDescription)
      }
    }
    if let conflictErr = error as? DriveConflictResolutionError {
      switch conflictErr {
      case .conflictNotFound:
        return .notFound(conflictErr.localizedDescription)
      case .accountMismatch:
        return .authRequired(code: "account_mismatch", message: conflictErr.localizedDescription)
      case .incompatibleAction:
        return .invalidArgument(conflictErr.localizedDescription)
      case .missingStagedLocalFile:
        return .notFound(conflictErr.localizedDescription)
      case .invalidStagedFilePath:
        return .blockedByGuard(code: "invalid_staged_file_path", message: conflictErr.localizedDescription)
      case .serverVersionChangedAgain:
        return .blockedByGuard(code: "version_conflict", message: conflictErr.localizedDescription)
      case .newShareLinksDetected:
        return .blockedByGuard(code: "new_share_links_detected", message: conflictErr.localizedDescription)
      case .conflictCopyCollisionExhausted:
        return .blockedByGuard(code: "conflict_copy_collision", message: conflictErr.localizedDescription)
      case .asyncJobFailed, .asyncJobTimedOut:
        return .generalError(code: "server_job_error", message: conflictErr.localizedDescription)
      case .apiError(let apiErr):
        return mapAPIError(apiErr)
      }
    }
    if let shareErr = error as? DriveShareLinkError {
      switch shareErr {
      case .invalidInput(let msg):
        return .invalidArgument(msg)
      case .itemNotFound, .shareLinkNotFound:
        return .notFound(shareErr.localizedDescription)
      case .apiError(let apiErr):
        return mapAPIError(apiErr)
      }
    }
    if let apiErr = error as? DriveAPIError {
      return mapAPIError(apiErr)
    }
    if let oauthErr = error as? DriveOAuthError {
      switch oauthErr {
      case .invalidInstanceURL, .invalidCallbackURL:
        return .invalidArgument(oauthErr.localizedDescription)
      case .appTooOld:
        return .protocolIncompatible(oauthErr.localizedDescription)
      case .userIdMismatch:
        return .blockedByGuard(code: "user_id_mismatch", message: oauthErr.localizedDescription)
      case .differentAccountAlreadySignedIn:
        return .blockedByGuard(code: "already_signed_in", message: oauthErr.localizedDescription)
      case .lockedAccountRequiresReconciliation:
        return .blockedByGuard(code: "account_locked", message: oauthErr.localizedDescription)
      case .authorizationDenied, .stateMismatch, .issuerMismatch, .callbackTimedOut, .tokenExchangeFailed:
        return .authRequired(code: "oauth_failed", message: oauthErr.localizedDescription)
      case .loopbackBindFailed, .capabilitiesFetchFailed, .invalidTokenResponse, .revocationFailed:
        return .generalError(code: "oauth_error", message: oauthErr.localizedDescription)
      }
    }
    if let reconErr = error as? DriveAccountReconciliationError {
      return .blockedByGuard(code: "already_signed_in", message: reconErr.localizedDescription)
    }
    if let signOutErr = error as? DriveSignOutError {
      switch signOutErr {
      case .noPendingDirtyHold:
        return .notFound(signOutErr.localizedDescription)
      case .exportFailed:
        return .blockedByGuard(code: "export_failed", message: signOutErr.localizedDescription)
      case .signOutLocked:
        return .blockedByGuard(code: "sign_out_locked", message: signOutErr.localizedDescription)
      case .keychainAccessUnavailable(let code, let message):
        return .serviceUnavailable("Keychain unavailable (\(code)): \(message)")
      }
    }
    if let domainErr = error as? DriveDomainLifecycleError {
      return .serviceUnavailable(domainErr.localizedDescription)
    }
    if let xpcErr = error as? DriveExtensionXPCError {
      return .serviceUnavailable(xpcErr.localizedDescription)
    }
    if let authErr = error as? AuthStoreError {
      switch authErr {
      case .appGroupUnavailable, .keychainMissingEntitlement:
        return .serviceUnavailable(authErr.localizedDescription)
      case .pendingRevocationUnprocessed, .pendingRevocationCorrupted:
        return .blockedByGuard(code: "pending_revocation", message: authErr.localizedDescription)
      default:
        return .generalError(code: "auth_store_error", message: authErr.localizedDescription)
      }
    }
    if let tlsErr = error as? OutpostTLSTrustError {
      return .invalidArgument(tlsErr.localizedDescription)
    }
    return .generalError(code: "core_error", message: error.localizedDescription)
  }

  private static func mapAPIError(_ apiErr: DriveAPIError) -> OutpostDriveCLIError {
    switch apiErr {
    case .unauthenticated:
      return .authRequired(code: "not_signed_in", message: apiErr.localizedDescription)
    case .revoked:
      return .authRequired(code: "account_revoked", message: apiErr.localizedDescription)
    case .invalidInstanceURL:
      return .invalidArgument(apiErr.localizedDescription)
    case .appTooOld:
      return .protocolIncompatible(apiErr.localizedDescription)
    case .versionConflict:
      return .blockedByGuard(code: "version_conflict", message: apiErr.localizedDescription)
    case .filenameCollision:
      return .blockedByGuard(code: "already_exists", message: apiErr.localizedDescription)
    case .sharingPaused:
      return .blockedByGuard(code: "sharing_paused", message: apiErr.localizedDescription)
    case .notFound:
      return .notFound(apiErr.localizedDescription)
    case .httpError(_, let code, let message):
      return .generalError(code: code ?? "http_error", message: message)
    case .invalidResponse(let detail):
      return .generalError(code: "invalid_response", message: detail)
    case .networkError(let detail):
      return .generalError(code: "network_error", message: detail)
    case .configurationError(let detail):
      return .serviceUnavailable(detail)
    }
  }
}

/// Structured JSON error envelope written to stderr when `--json` is enabled (Wave 1 parity).
public struct OutpostDriveCLIErrorEnvelope: Codable, Equatable, Sendable {
  public struct ErrorBody: Codable, Equatable, Sendable {
    public let code: String
    public let message: String
    public let exitCode: Int32

    public enum CodingKeys: String, CodingKey {
      case code
      case message
      case exitCode = "exit_code"
    }

    public init(code: String, message: String, exitCode: Int32) {
      self.code = code
      self.message = message
      self.exitCode = exitCode
    }
  }

  public let ok: Bool
  public let error: ErrorBody

  public init(cliError: OutpostDriveCLIError) {
    self.ok = false
    self.error = ErrorBody(
      code: cliError.code,
      message: cliError.localizedDescription,
      exitCode: cliError.exitCode.rawValue
    )
  }
}
