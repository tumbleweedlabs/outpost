import Darwin
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import Security

/// Resolves sibling executable paths between bare `Contents/MacOS/outpost-drive`
/// (which passes 100% of `NSFileProviderManager` + restricted XPC) and the nested
/// `Contents/Helpers/outpost-drive.app/Contents/MacOS/outpost-drive` (which holds
/// the embedded Mac provisioning profile + `keychain-access-groups` per Apple TN3125
/// and `drive/macos/README.md`).
public enum OutpostDriveCLIBundlePaths {
  public static let keychainHelperSubcommand = "__keychain-helper"

  /// When running as `.../Outpost Drive.app/Contents/MacOS/outpost-drive`,
  /// returns `.../Outpost Drive.app/Contents/Helpers/outpost-drive.app/Contents/MacOS/outpost-drive`
  /// if present and executable.
  public static func resolveKeychainHelperExecutableURL(
    currentExecutablePath: String,
    fileManager: FileManager = .default
  ) -> URL? {
    let resolved = URL(fileURLWithPath: currentExecutablePath).resolvingSymlinksInPath()
    let macOSDir = resolved.deletingLastPathComponent()
    let contentsDir = macOSDir.deletingLastPathComponent()
    guard macOSDir.lastPathComponent == "MacOS",
          contentsDir.lastPathComponent == "Contents" else {
      return nil
    }
    let enclosingApp = contentsDir.deletingLastPathComponent()
    if enclosingApp.lastPathComponent == "outpost-drive.app",
       enclosingApp.deletingLastPathComponent().lastPathComponent == "Helpers" {
      return nil
    }
    let helperExec = contentsDir
      .appendingPathComponent("Helpers", isDirectory: true)
      .appendingPathComponent("outpost-drive.app", isDirectory: true)
      .appendingPathComponent("Contents", isDirectory: true)
      .appendingPathComponent("MacOS", isDirectory: true)
      .appendingPathComponent("outpost-drive", isDirectory: false)
    guard fileManager.isExecutableFile(atPath: helperExec.path) else {
      return nil
    }
    return helperExec
  }

  /// When running as `.../Outpost Drive.app/Contents/Helpers/outpost-drive.app/Contents/MacOS/outpost-drive`,
  /// returns `.../Outpost Drive.app/Contents/MacOS/outpost-drive` if present and executable.
  public static func resolveMainCLIExecutableURL(
    currentExecutablePath: String,
    fileManager: FileManager = .default
  ) -> URL? {
    let resolved = URL(fileURLWithPath: currentExecutablePath).resolvingSymlinksInPath()
    let macOSDir = resolved.deletingLastPathComponent()
    let helperContentsDir = macOSDir.deletingLastPathComponent()
    let helperAppDir = helperContentsDir.deletingLastPathComponent()
    let helpersDir = helperAppDir.deletingLastPathComponent()
    let outerContentsDir = helpersDir.deletingLastPathComponent()
    guard macOSDir.lastPathComponent == "MacOS",
          helperContentsDir.lastPathComponent == "Contents",
          helperAppDir.lastPathComponent == "outpost-drive.app",
          helpersDir.lastPathComponent == "Helpers",
          outerContentsDir.lastPathComponent == "Contents" else {
      return nil
    }
    let mainExec = outerContentsDir
      .appendingPathComponent("MacOS", isDirectory: true)
      .appendingPathComponent("outpost-drive", isDirectory: false)
    guard fileManager.isExecutableFile(atPath: mainExec.path) else {
      return nil
    }
    return mainExec
  }

  /// Returns the outer `Contents/MacOS/outpost-drive` URL when `Contents/Helpers/outpost-drive.app`
  /// is invoked directly for a user verb so `NSFileProviderManager` + restricted XPC work seamlessly
  /// while Data Protection Keychain ops delegate back into `outpost-drive.app __keychain-helper`.
  public static func shouldDelegateFromHelperToMainCLI(
    arguments: [String],
    currentExecutablePath: String,
    fileManager: FileManager = .default
  ) -> URL? {
    guard let first = arguments.first else {
      return nil
    }
    if first == keychainHelperSubcommand ||
       first == "--version" || first == "-V" ||
       first == "--help" || first == "-h" || first == "help" {
      return nil
    }
    return resolveMainCLIExecutableURL(
      currentExecutablePath: currentExecutablePath,
      fileManager: fileManager
    )
  }
}

/// Validates that a `__keychain-helper` invocation came directly from our own companion
/// `Contents/MacOS/outpost-drive` executable (matching exact bundle sibling path AND,
/// on signed builds, valid Apple code signature with the exact same Team ID and expected
/// signing identifier), preventing arbitrary local processes from reading/mutating the
/// Data Protection Keychain via the helper binary.
public enum CLIKeychainHelperCallerValidator {
  public static func isTrustedParentProcess(
    config: OutpostDriveMacConfig,
    currentExecutablePath: String?,
    parentPID: pid_t = getppid()
  ) -> Bool {
    guard parentPID > 1,
          let currentExecutablePath,
          let expectedMainURL = OutpostDriveCLIBundlePaths.resolveMainCLIExecutableURL(
            currentExecutablePath: currentExecutablePath
          ) else {
      return false
    }

    // 1. Verify parent executable path resolves to the exact sibling `Contents/MacOS/outpost-drive`.
    var pathBuf = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
    let len = proc_pidpath(parentPID, &pathBuf, UInt32(pathBuf.count))
    guard len > 0 else { return false }
    let parentExecPath = String(
      decoding: pathBuf.prefix(Int(len)).map { UInt8(bitPattern: $0) },
      as: UTF8.self
    )
    let resolvedParent = URL(fileURLWithPath: parentExecPath).resolvingSymlinksInPath().standardizedFileURL.path
    let resolvedExpected = expectedMainURL.resolvingSymlinksInPath().standardizedFileURL.path
    guard resolvedParent == resolvedExpected else {
      return false
    }

    // 2. Verify code-signing identity of parent process via Security.framework.
    //    When our helper binary itself has a valid signing Team ID (all signed builds),
    //    require the parent process to pass `SecCodeCheckValidity` against the same Team ID
    //    and an expected Outpost Drive CLI signing identifier.
    var selfCode: SecCode?
    guard SecCodeCopySelf([], &selfCode) == errSecSuccess, let selfCode else {
      return false
    }
    var selfStatic: SecStaticCode?
    var selfTeamID: String?
    if SecCodeCopyStaticCode(selfCode, [], &selfStatic) == errSecSuccess, let selfStatic {
      var infoCF: CFDictionary?
      if SecCodeCopySigningInformation(selfStatic, SecCSFlags(rawValue: kSecCSSigningInformation), &infoCF) == errSecSuccess,
         let info = infoCF as? [String: Any],
         let team = info[kSecCodeInfoTeamIdentifier as String] as? String,
         !team.isEmpty {
        selfTeamID = team
      }
    }

    let attrs: [String: Any] = [kSecGuestAttributePid as String: NSNumber(value: parentPID)]
    var parentCode: SecCode?
    guard SecCodeCopyGuestWithAttributes(nil, attrs as CFDictionary, [], &parentCode) == errSecSuccess,
          let parentCode else {
      return false
    }

    if let teamID = selfTeamID {
      let allowedIdentifiers = [
        "\(config.appBundleID).cli-bin",
        config.appBundleID,
        "outpost-drive",
      ]
      let idClause = allowedIdentifiers
        .map { "identifier \"\($0)\"" }
        .joined(separator: " or ")
      let requirementString = "anchor apple generic and (\(idClause)) and certificate leaf[subject.OU] = \"\(teamID)\""
      var requirement: SecRequirement?
      guard SecRequirementCreateWithString(requirementString as CFString, [], &requirement) == errSecSuccess,
            let requirement else {
        return false
      }
      return SecCodeCheckValidity(parentCode, [], requirement) == errSecSuccess
    }

    // Unsigned local/CI build: path match already verified above.
    return true
  }
}

/// Private stdin/stdout JSON protocol between bare `Contents/MacOS/outpost-drive`
/// and `Contents/Helpers/outpost-drive.app __keychain-helper`.
/// Never passes credentials in argv or environment variables, and ignores any
/// caller-supplied access group on the helper side.
public struct CLIKeychainHelperRequest: Codable, Equatable, Sendable {
  public let op: String
  public let record: AuthCredentialRecord?

  public init(op: String, record: AuthCredentialRecord? = nil) {
    self.op = op
    self.record = record
  }
}

public struct CLIKeychainHelperResponse: Codable, Equatable, Sendable {
  public let status: String
  public let record: AuthCredentialRecord?
  public let code: String?
  public let message: String?
  public let osStatus: Int32?

  public enum CodingKeys: String, CodingKey {
    case status
    case record
    case code
    case message
    case osStatus = "os_status"
  }

  public init(
    status: String,
    record: AuthCredentialRecord? = nil,
    code: String? = nil,
    message: String? = nil,
    osStatus: Int32? = nil
  ) {
    self.status = status
    self.record = record
    self.code = code
    self.message = message
    self.osStatus = osStatus
  }
}

/// Executes direct `KeychainCredentialStorage` operations inside `Contents/Helpers/outpost-drive.app`
/// WITHOUT acquiring `AppGroupFileLock` (the parent CLI already holds `OutpostAuthStoreCore.lock`,
/// preventing any cross-process lock re-entrancy or deadlock).
///
/// Always enforces `callerValidator` and always pins `accessGroup` to the helper bundle's own
/// resolved `OutpostDriveMacConfig.keychainAccessGroup` (never accepting an access group from stdin).
public enum CLIKeychainHelperMode {
  public static func run(
    stdinData: Data,
    pinnedAccessGroup: String?,
    callerValidator: () -> Bool,
    storageFactory: (String?) -> CredentialStorage = { group in
      KeychainCredentialStorage(accessGroup: group, profile: .drive)
    }
  ) -> (exitCode: Int32, stdoutData: Data) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]

    func encode(_ resp: CLIKeychainHelperResponse, exitCode: Int32 = 0) -> (Int32, Data) {
      let data = (try? encoder.encode(resp)) ?? Data("{\"status\":\"error\",\"message\":\"encode failed\"}\n".utf8)
      return (exitCode, data)
    }

    guard callerValidator() else {
      return encode(
        CLIKeychainHelperResponse(
          status: "configuration_error",
          code: "untrusted_caller",
          message: "Refused Keychain helper request from untrusted caller process."
        ),
        exitCode: 1
      )
    }

    let request: CLIKeychainHelperRequest
    do {
      request = try JSONDecoder().decode(CLIKeychainHelperRequest.self, from: stdinData)
    } catch {
      return encode(
        CLIKeychainHelperResponse(
          status: "error",
          code: "invalid_request",
          message: "Failed to decode Keychain helper request: \(error.localizedDescription)"
        ),
        exitCode: 2
      )
    }

    let storage = storageFactory(pinnedAccessGroup)

    switch request.op {
    case "read":
      switch storage.read() {
      case .empty:
        return encode(CLIKeychainHelperResponse(status: "empty"))
      case .ok(let record):
        return encode(CLIKeychainHelperResponse(status: "ok", record: record))
      case .temporarilyUnavailable(let code, let message):
        return encode(CLIKeychainHelperResponse(status: "temporarily_unavailable", code: code, message: message))
      case .unreadable(let code, let message):
        return encode(CLIKeychainHelperResponse(status: "unreadable", code: code, message: message))
      case .configurationError(let code, let message):
        return encode(CLIKeychainHelperResponse(status: "configuration_error", code: code, message: message))
      }

    case "save":
      guard let record = request.record else {
        return encode(
          CLIKeychainHelperResponse(status: "error", code: "invalid_record", message: "Missing credential record."),
          exitCode: 2
        )
      }
      do {
        try storage.save(record)
        return encode(CLIKeychainHelperResponse(status: "ok"))
      } catch AuthStoreError.invalidRecord {
        return encode(CLIKeychainHelperResponse(status: "error", code: "invalid_record", message: AuthStoreError.invalidRecord.localizedDescription))
      } catch AuthStoreError.keychainMissingEntitlement(let group) {
        return encode(
          CLIKeychainHelperResponse(
            status: "configuration_error",
            code: "keychain_missing_entitlement",
            message: AuthStoreError.keychainMissingEntitlement(accessGroup: group).localizedDescription
          )
        )
      } catch AuthStoreError.keychainWriteFailed(let osStatus) {
        return encode(
          CLIKeychainHelperResponse(
            status: "error",
            code: "keychain_write_failed",
            message: AuthStoreError.keychainWriteFailed(osStatus).localizedDescription,
            osStatus: osStatus
          )
        )
      } catch {
        return encode(CLIKeychainHelperResponse(status: "error", code: "keychain_error", message: error.localizedDescription))
      }

    case "clear":
      do {
        try storage.clear()
        return encode(CLIKeychainHelperResponse(status: "ok"))
      } catch AuthStoreError.keychainMissingEntitlement(let group) {
        return encode(
          CLIKeychainHelperResponse(
            status: "configuration_error",
            code: "keychain_missing_entitlement",
            message: AuthStoreError.keychainMissingEntitlement(accessGroup: group).localizedDescription
          )
        )
      } catch AuthStoreError.keychainDeleteFailed(let osStatus) {
        return encode(
          CLIKeychainHelperResponse(
            status: "error",
            code: "keychain_delete_failed",
            message: AuthStoreError.keychainDeleteFailed(osStatus).localizedDescription,
            osStatus: osStatus
          )
        )
      } catch {
        return encode(CLIKeychainHelperResponse(status: "error", code: "keychain_error", message: error.localizedDescription))
      }

    default:
      return encode(
        CLIKeychainHelperResponse(status: "error", code: "unknown_op", message: "Unknown Keychain helper operation '\(request.op)'."),
        exitCode: 2
      )
    }
  }
}

public protocol CLIKeychainHelperTransport: Sendable {
  func invoke(_ request: CLIKeychainHelperRequest) throws -> CLIKeychainHelperResponse
}

/// Spawns `Contents/Helpers/outpost-drive.app/Contents/MacOS/outpost-drive __keychain-helper`
/// over private stdin/stdout pipes with a bounded deadline (zero `Thread.sleep` waits).
public final class SubprocessCLIKeychainHelperTransport: CLIKeychainHelperTransport, @unchecked Sendable {
  public let helperExecutableURL: URL
  public let timeoutSeconds: TimeInterval

  public init(helperExecutableURL: URL, timeoutSeconds: TimeInterval = 10.0) {
    self.helperExecutableURL = helperExecutableURL
    self.timeoutSeconds = max(1.0, timeoutSeconds)
  }

  public func invoke(_ request: CLIKeychainHelperRequest) throws -> CLIKeychainHelperResponse {
    let inputData = try JSONEncoder().encode(request)

    let process = Process()
    process.executableURL = helperExecutableURL
    process.arguments = [OutpostDriveCLIBundlePaths.keychainHelperSubcommand]

    let stdinPipe = Pipe()
    let stdoutPipe = Pipe()
    let stderrPipe = Pipe()
    process.standardInput = stdinPipe
    process.standardOutput = stdoutPipe
    process.standardError = stderrPipe

    let finished = DispatchSemaphore(value: 0)
    process.terminationHandler = { _ in
      finished.signal()
    }

    try process.run()

    let stdoutBox = DataBox()
    let stderrBox = DataBox()
    let readGroup = DispatchGroup()

    readGroup.enter()
    DispatchQueue.global(qos: .userInitiated).async {
      stdoutBox.set(stdoutPipe.fileHandleForReading.readDataToEndOfFile())
      readGroup.leave()
    }
    readGroup.enter()
    DispatchQueue.global(qos: .userInitiated).async {
      stderrBox.set(stderrPipe.fileHandleForReading.readDataToEndOfFile())
      readGroup.leave()
    }

    do {
      try stdinPipe.fileHandleForWriting.write(contentsOf: inputData)
      try stdinPipe.fileHandleForWriting.close()
    } catch {
      try? stdinPipe.fileHandleForWriting.close()
    }

    let waitResult = finished.wait(timeout: .now() + timeoutSeconds)
    if waitResult == .timedOut {
      process.terminate()
      _ = finished.wait(timeout: .now() + 1.0)
      return CLIKeychainHelperResponse(
        status: "temporarily_unavailable",
        code: "keychain_helper_timeout",
        message: "Keychain helper timed out after \(Int(timeoutSeconds))s."
      )
    }

    readGroup.wait()
    let outData = stdoutBox.get()
    guard !outData.isEmpty else {
      let errText = String(data: stderrBox.get(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
      return CLIKeychainHelperResponse(
        status: "configuration_error",
        code: "keychain_helper_failed",
        message: errText?.isEmpty == false ? errText! : "Keychain helper exited with status \(process.terminationStatus) without output."
      )
    }

    return try JSONDecoder().decode(CLIKeychainHelperResponse.self, from: outData)
  }
}

private final class DataBox: @unchecked Sendable {
  private let lock = NSLock()
  private var data = Data()

  func set(_ value: Data) {
    lock.withLock { data = value }
  }

  func get() -> Data {
    lock.withLock { data }
  }
}

/// Hybrid `CredentialStorage` used by `OutpostDriveCLICore`:
/// tries direct Data Protection Keychain first; on `keychain_missing_entitlement` (`-34018`,
/// expected inside bare `Contents/MacOS/outpost-drive` per Apple TN3125 & spike #1346),
/// delegates transparently to the profile-backed `Contents/Helpers/outpost-drive.app` helper.
public final class CLIHybridCredentialStorage: CredentialStorage, @unchecked Sendable {
  public let accessGroup: String?
  public let primary: CredentialStorage
  public let helperTransport: CLIKeychainHelperTransport?

  public init(
    accessGroup: String?,
    primary: CredentialStorage? = nil,
    helperTransport: CLIKeychainHelperTransport? = nil
  ) {
    self.accessGroup = resolveKeychainAccessGroup(accessGroup)
    self.primary = primary ?? KeychainCredentialStorage(accessGroup: accessGroup, profile: .drive)
    self.helperTransport = helperTransport
  }

  public func read() -> CredentialReadResult {
    let direct = primary.read()
    guard case .configurationError(let code, _) = direct,
          code == "keychain_missing_entitlement",
          let helperTransport else {
      return direct
    }

    do {
      let resp = try helperTransport.invoke(CLIKeychainHelperRequest(op: "read"))
      switch resp.status {
      case "empty":
        return .empty
      case "ok":
        if let record = resp.record, record.isValid {
          return .ok(record)
        }
        return .unreadable(code: "malformed_record", message: "Keychain helper returned an invalid credential record.")
      case "temporarily_unavailable":
        return .temporarilyUnavailable(
          code: resp.code ?? "keychain_helper_unavailable",
          message: resp.message ?? "Keychain helper temporarily unavailable."
        )
      case "unreadable":
        return .unreadable(
          code: resp.code ?? "keychain_unreadable",
          message: resp.message ?? "Keychain credentials could not be decoded."
        )
      case "configuration_error":
        return .configurationError(
          code: resp.code ?? "keychain_missing_entitlement",
          message: resp.message ?? "Keychain helper missing entitlement."
        )
      default:
        return .unreadable(
          code: resp.code ?? "keychain_helper_error",
          message: resp.message ?? "Keychain helper failed."
        )
      }
    } catch {
      return .configurationError(
        code: "keychain_helper_failed",
        message: "Failed to invoke Keychain helper: \(error.localizedDescription)"
      )
    }
  }

  public func save(_ record: AuthCredentialRecord) throws {
    do {
      try primary.save(record)
    } catch AuthStoreError.keychainMissingEntitlement {
      guard let helperTransport else {
        throw AuthStoreError.keychainMissingEntitlement(accessGroup: accessGroup)
      }
      let resp = try helperTransport.invoke(CLIKeychainHelperRequest(op: "save", record: record))
      switch resp.status {
      case "ok":
        return
      case "configuration_error":
        throw AuthStoreError.keychainMissingEntitlement(accessGroup: accessGroup)
      default:
        if resp.code == "invalid_record" {
          throw AuthStoreError.invalidRecord
        }
        if let osStatus = resp.osStatus {
          throw AuthStoreError.keychainWriteFailed(osStatus)
        }
        throw AuthStoreError.keychainWriteFailed(errSecIO)
      }
    }
  }

  public func clear() throws {
    do {
      try primary.clear()
    } catch AuthStoreError.keychainMissingEntitlement {
      guard let helperTransport else {
        throw AuthStoreError.keychainMissingEntitlement(accessGroup: accessGroup)
      }
      let resp = try helperTransport.invoke(CLIKeychainHelperRequest(op: "clear"))
      switch resp.status {
      case "ok":
        return
      case "configuration_error":
        throw AuthStoreError.keychainMissingEntitlement(accessGroup: accessGroup)
      default:
        if let osStatus = resp.osStatus {
          throw AuthStoreError.keychainDeleteFailed(osStatus)
        }
        throw AuthStoreError.keychainDeleteFailed(errSecIO)
      }
    }
  }
}
