import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import XCTest
@testable import OutpostDriveCLICore

private final class MissingEntitlementCredentialStorage: CredentialStorage, @unchecked Sendable {
  let accessGroup: String?
  init(accessGroup: String? = "89YC3TME7T.com.tumbleweedlabs.outpost.drive") {
    self.accessGroup = accessGroup
  }
  func read() -> CredentialReadResult {
    .configurationError(
      code: "keychain_missing_entitlement",
      message: AuthStoreError.keychainMissingEntitlement(accessGroup: accessGroup).localizedDescription
    )
  }
  func save(_ record: AuthCredentialRecord) throws {
    throw AuthStoreError.keychainMissingEntitlement(accessGroup: accessGroup)
  }
  func clear() throws {
    throw AuthStoreError.keychainMissingEntitlement(accessGroup: accessGroup)
  }
}

private final class InMemoryHelperBackingStorage: CredentialStorage, @unchecked Sendable {
  private let lock = NSLock()
  var stored: AuthCredentialRecord?

  func read() -> CredentialReadResult {
    lock.withLock {
      if let stored { return .ok(stored) }
      return .empty
    }
  }

  func save(_ record: AuthCredentialRecord) throws {
    guard record.isValid else { throw AuthStoreError.invalidRecord }
    lock.withLock { stored = record }
  }

  func clear() throws {
    lock.withLock { stored = nil }
  }
}

private final class InProcessHelperTransport: CLIKeychainHelperTransport, @unchecked Sendable {
  let backing: InMemoryHelperBackingStorage
  private let lock = NSLock()
  var capturedRequests: [CLIKeychainHelperRequest] = []

  init(backing: InMemoryHelperBackingStorage) {
    self.backing = backing
  }

  func invoke(_ request: CLIKeychainHelperRequest) throws -> CLIKeychainHelperResponse {
    lock.withLock { capturedRequests.append(request) }
    let reqData = try JSONEncoder().encode(request)
    let (exitCode, outData) = CLIKeychainHelperMode.run(
      stdinData: reqData,
      pinnedAccessGroup: "89YC3TME7T.com.tumbleweedlabs.outpost.drive",
      callerValidator: { true },
      storageFactory: { _ in
        self.backing
      }
    )
    XCTAssertEqual(exitCode, 0)
    return try JSONDecoder().decode(CLIKeychainHelperResponse.self, from: outData)
  }
}

final class CLIKeychainBridgeTests: XCTestCase {
  func testBundlePathResolutionBetweenBareCLIAndNestedHelper() throws {
    let tmp = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-cli-bundle-paths-\(UUID().uuidString.lowercased())", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tmp) }

    let app = tmp.appendingPathComponent("Outpost Drive.app", isDirectory: true)
    let mainCLI = app.appendingPathComponent("Contents/MacOS/outpost-drive")
    let helperCLI = app.appendingPathComponent("Contents/Helpers/outpost-drive.app/Contents/MacOS/outpost-drive")

    try FileManager.default.createDirectory(at: mainCLI.deletingLastPathComponent(), withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: helperCLI.deletingLastPathComponent(), withIntermediateDirectories: true)
    try Data("#!/bin/sh\n".utf8).write(to: mainCLI)
    try Data("#!/bin/sh\n".utf8).write(to: helperCLI)
    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: mainCLI.path)
    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: helperCLI.path)

    XCTAssertEqual(
      OutpostDriveCLIBundlePaths.resolveKeychainHelperExecutableURL(currentExecutablePath: mainCLI.path)?.standardizedFileURL,
      helperCLI.standardizedFileURL
    )
    XCTAssertEqual(
      OutpostDriveCLIBundlePaths.resolveMainCLIExecutableURL(currentExecutablePath: helperCLI.path)?.standardizedFileURL,
      mainCLI.standardizedFileURL
    )
    // Helper delegates normal verbs to bare Contents/MacOS/outpost-drive, but NEVER __keychain-helper or --version.
    XCTAssertEqual(
      OutpostDriveCLIBundlePaths.shouldDelegateFromHelperToMainCLI(
        arguments: ["status", "--json"],
        currentExecutablePath: helperCLI.path
      )?.standardizedFileURL,
      mainCLI.standardizedFileURL
    )
    XCTAssertNil(
      OutpostDriveCLIBundlePaths.shouldDelegateFromHelperToMainCLI(
        arguments: ["__keychain-helper"],
        currentExecutablePath: helperCLI.path
      )
    )
    XCTAssertNil(
      OutpostDriveCLIBundlePaths.shouldDelegateFromHelperToMainCLI(
        arguments: ["--version"],
        currentExecutablePath: helperCLI.path
      )
    )
    XCTAssertNil(
      OutpostDriveCLIBundlePaths.shouldDelegateFromHelperToMainCLI(
        arguments: ["status"],
        currentExecutablePath: mainCLI.path
      )
    )
  }

  func testHybridStorageDelegatesReadSaveAndClearOnMissingEntitlement() throws {
    let backing = InMemoryHelperBackingStorage()
    let transport = InProcessHelperTransport(backing: backing)
    let bridge = CLIHybridCredentialStorage(
      accessGroup: "89YC3TME7T.com.tumbleweedlabs.outpost.drive",
      primary: MissingEntitlementCredentialStorage(),
      helperTransport: transport
    )

    // Initially empty via helper.
    XCTAssertEqual(bridge.read(), .empty)

    let record = AuthCredentialRecord(
      instanceUrl: "https://cloud.example.test",
      clientId: "outpost-drive",
      familyId: "fam_123",
      refreshToken: "ref_secret_token",
      accessToken: "acc_secret_token",
      accessExpiresAt: "2026-12-25T00:00:00Z"
    )
    try bridge.save(record)
    XCTAssertEqual(backing.stored, record)
    XCTAssertEqual(bridge.read(), .ok(record))

    try bridge.clear()
    XCTAssertNil(backing.stored)
    XCTAssertEqual(bridge.read(), .empty)
    XCTAssertEqual(transport.capturedRequests.map(\.op), ["read", "save", "read", "clear", "read"])
  }

  func testHybridStorageUsesDirectKeychainWithoutCallingHelperWhenEntitled() throws {
    let direct = InMemoryHelperBackingStorage()
    let helperBacking = InMemoryHelperBackingStorage()
    let transport = InProcessHelperTransport(backing: helperBacking)
    let bridge = CLIHybridCredentialStorage(
      accessGroup: "89YC3TME7T.com.tumbleweedlabs.outpost.drive",
      primary: direct,
      helperTransport: transport
    )

    let record = AuthCredentialRecord(
      instanceUrl: "https://cloud.example.test",
      clientId: "outpost-drive",
      familyId: "fam_direct",
      refreshToken: "ref_direct",
      accessToken: "acc_direct",
      accessExpiresAt: "2026-12-25T00:00:00Z"
    )
    try bridge.save(record)
    XCTAssertEqual(bridge.read(), .ok(record))
    try bridge.clear()
    XCTAssertEqual(bridge.read(), .empty)
    XCTAssertTrue(transport.capturedRequests.isEmpty)
  }

  func testKeychainHelperRejectsUntrustedCallerAndIgnoresInjectedAccessGroup() throws {
    let rawRequestWithInjectedGroup = Data(
      #"{"op":"read","access_group":"EVILTEAMID.com.evil.app"}"#.utf8
    )

    // 1. Untrusted caller is rejected before touching Keychain.
    let (untrustedExit, untrustedOut) = CLIKeychainHelperMode.run(
      stdinData: rawRequestWithInjectedGroup,
      pinnedAccessGroup: "89YC3TME7T.com.tumbleweedlabs.outpost.drive",
      callerValidator: { false },
      storageFactory: { _ in
        XCTFail("Untrusted caller must never invoke storageFactory")
        return InMemoryHelperBackingStorage()
      }
    )
    XCTAssertEqual(untrustedExit, 1)
    let untrustedResp = try JSONDecoder().decode(CLIKeychainHelperResponse.self, from: untrustedOut)
    XCTAssertEqual(untrustedResp.code, "untrusted_caller")

    // 2. Trusted caller always receives the pinned access group, ignoring stdin `access_group`.
    final class GroupBox: @unchecked Sendable { var seen: String? }
    let box = GroupBox()
    let (okExit, _) = CLIKeychainHelperMode.run(
      stdinData: rawRequestWithInjectedGroup,
      pinnedAccessGroup: "89YC3TME7T.com.tumbleweedlabs.outpost.drive",
      callerValidator: { true },
      storageFactory: { group in
        box.seen = group
        return InMemoryHelperBackingStorage()
      }
    )
    XCTAssertEqual(okExit, 0)
    XCTAssertEqual(box.seen, "89YC3TME7T.com.tumbleweedlabs.outpost.drive")
  }
}
