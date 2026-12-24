import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest

final class MockDriveExtensionXPCClient: DriveExtensionXPCClient, @unchecked Sendable {
  private let lock = NSLock()
  var pingResponse = XPCExtensionPingResponse(
    ok: true,
    extensionBundleId: "com.tumbleweedlabs.outpost.drive.file-provider",
    domainIdentifier: "com.tumbleweedlabs.outpost.drive.domain",
    supportsSyncingTrash: false,
    isPaused: false,
    appGroupReadable: true,
    pendingShareLinkHandoffs: 0
  )
  var diagnosticsResponse = XPCExtensionDiagnosticsResponse(
    ok: true,
    appGroupOk: true,
    keychainOk: true,
    supportsSyncingTrash: false,
    lastError: nil
  )
  var notifyCount = 0
  var pingError: Error?

  func ping() async throws -> XPCExtensionPingResponse {
    if let err = lock.withLock({ pingError }) { throw err }
    return lock.withLock { pingResponse }
  }

  func notifyControlStateChanged() async throws -> XPCSimpleAck {
    lock.withLock { notifyCount += 1 }
    return XPCSimpleAck(ok: true)
  }

  func fetchDiagnostics() async throws -> XPCExtensionDiagnosticsResponse {
    lock.withLock { diagnosticsResponse }
  }

  func triggerRevocationCheck(reason: String) async throws -> XPCSimpleAck {
    XPCSimpleAck(ok: true, message: reason)
  }
}

final class DriveControlPlaneTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    try super.setUpWithError()
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-controlplane-tests-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
    try super.tearDownWithError()
  }

  func testPauseResumeSyncNowPathResolutionAndStatusSnapshot() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    _ = try await domainController.registerDomain()
    let xpcClient = MockDriveExtensionXPCClient()

    let stateStore = FileProviderStateStore(rootDirectoryURL: layout.fileProviderStateDirectoryURL)
    stateStore.saveCachedItem(
      CachedDriveItemRecord(
        id: "folder-notes",
        name: "Notes",
        parentId: nil,
        isFolder: true,
        path: "Notes",
        updatedAt: "2026-12-24T13:00:00Z"
      )
    )
    stateStore.saveCachedItem(
      CachedDriveItemRecord(
        id: "file-daily",
        name: "daily.md",
        parentId: "folder-notes",
        isFolder: false,
        path: "Notes/daily.md",
        updatedAt: "2026-12-24T13:00:00Z"
      )
    )

    let controlPlane = DriveControlPlane(
      layout: layout,
      authStore: authStore,
      domainController: domainController,
      xpcClient: xpcClient
    )

    // Initial status is synced with mountpoint resolved.
    let initial = await controlPlane.status()
    XCTAssertEqual(initial.connectionState, .synced)
    XCTAssertEqual(initial.mountpoint, domainClient.mountpointURL.path)
    XCTAssertFalse(initial.isPaused)

    // Pause sync -> status becomes .paused, XPC notified, syncNow rejected while paused.
    let pausedState = try await controlPlane.pause(by: .cli, reason: "Metered Wi-Fi")
    XCTAssertTrue(pausedState.isPaused)
    let pausedStatus = await controlPlane.status()
    XCTAssertEqual(pausedStatus.connectionState, .paused)
    XCTAssertTrue(pausedStatus.isPaused)
    do {
      _ = try await controlPlane.syncNow()
      XCTFail("Expected syncNow to throw .syncPaused while paused")
    } catch let error as DriveControlPlaneError {
      XCTAssertEqual(error, .syncPaused)
    }

    // Resume sync -> signals `.workingSet`, XPC notified, status returns to `.synced`.
    let resumedState = try await controlPlane.resume(by: .app)
    XCTAssertFalse(resumedState.isPaused)
    let resumedStatus = await controlPlane.status()
    XCTAssertEqual(resumedStatus.connectionState, .synced)

    // `sync now <path>` resolves file's parent folder container AND signals `.workingSet` + waitForStabilization.
    let fullFilePath = domainClient.mountpointURL.appendingPathComponent("Notes/daily.md").path
    let syncResult = try await controlPlane.syncNow(path: fullFilePath, waitForStabilization: true)
    XCTAssertEqual(syncResult.signaledContainers, ["folder-notes", NSFileProviderItemIdentifier.workingSet.rawValue])
    XCTAssertTrue(syncResult.stabilized)
    XCTAssertEqual(xpcClient.notifyCount, 2)

    // L2: Unknown path throws `.pathNotFound` instead of silently syncing root.
    do {
      _ = try await controlPlane.syncNow(path: "Notes/nonexistent.md")
      XCTFail("Expected pathNotFound for unknown path")
    } catch let err as DriveControlPlaneError {
      XCTAssertEqual(err, .pathNotFound("Notes/nonexistent.md"))
    }

    // L1: Resume cleared `.cannotSynchronize` error on the domain before signaling `.workingSet`.
    XCTAssertTrue(domainClient.snapshotOperations().contains(
      .signalErrorResolved(
        identifier: OutpostDriveMacConfig().domainIdentifier,
        errorDomain: NSFileProviderErrorDomain,
        errorCode: NSFileProviderError.cannotSynchronize.rawValue
      )
    ))
  }

  func testWatchStatusStreamsLiveTransitionsEvenWhenMenuBarAppIsClosed() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    _ = try await domainController.registerDomain()

    // Independent CLI-side control plane instance (no running menu-bar app).
    let cliControlPlane = DriveControlPlane(
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )

    let firstSyncedExp = expectation(description: "Received initial synced snapshot")
    let pausedExp = expectation(description: "Received live paused snapshot via DispatchSource watch")
    let receivedStates = LockedBox<[DriveConnectionState]>([])

    let watchTask = Task {
      for await snapshot in cliControlPlane.watchStatus() {
        let count = receivedStates.modify { arr -> Int in
          arr.append(snapshot.connectionState)
          return arr.count
        }
        if count == 1 && snapshot.connectionState == .synced {
          firstSyncedExp.fulfill()
        } else if snapshot.connectionState == .paused {
          pausedExp.fulfill()
          break
        }
      }
    }

    await fulfillment(of: [firstSyncedExp], timeout: 5.0)

    // Another process (or store write) updates control-state.json -> kernel DispatchSource wakes watchStatus!
    let externalControlStore = ControlStateStore(layout: layout)
    try externalControlStore.setPaused(true, by: .cli, reason: "External CLI pause")

    await fulfillment(of: [pausedExp], timeout: 5.0)
    watchTask.cancel()
    await watchTask.value

    let states = receivedStates.get()
    XCTAssertEqual(states.first, .synced)
    XCTAssertEqual(states.last, .paused)
  }

  func testDiagnosticsChecksAppGroupKeychainDomainAndExtensionHealthAndOpenUISignalsApp() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: OutpostDriveMacConfig(), client: domainClient)
    _ = try await domainController.registerDomain()
    let xpcClient = MockDriveExtensionXPCClient()
    let opener = RecordingDriveURLOpener()

    let controlPlane = DriveControlPlane(
      layout: layout,
      authStore: authStore,
      domainController: domainController,
      xpcClient: xpcClient,
      urlOpener: opener,
      appVersion: "0.3.0"
    )

    // Healthy diagnostics pass all checks and assert supportsSyncingTrash == false.
    let healthyReport = await controlPlane.diagnostics()
    XCTAssertTrue(healthyReport.overallOk)
    XCTAssertEqual(healthyReport.supportsSyncingTrash, false)
    XCTAssertEqual(healthyReport.appVersion, "0.3.0")
    XCTAssertEqual(healthyReport.checks.first { $0.name == "app_group" }?.status, .pass)
    XCTAssertEqual(healthyReport.checks.first { $0.name == "keychain" }?.status, .pass)
    XCTAssertEqual(healthyReport.checks.first { $0.name == "domain" }?.status, .pass)
    XCTAssertEqual(healthyReport.checks.first { $0.name == "extension_xpc" }?.status, .pass)

    // L4: Bare CLI missing Keychain entitlement (-34018) STILL passes when extension XPC verifies Keychain healthy!
    credStorage.result = .configurationError(code: "keychain_missing_entitlement", message: "Missing -34018")
    let bareCLIDiag = await controlPlane.diagnostics()
    XCTAssertTrue(bareCLIDiag.overallOk)
    XCTAssertEqual(bareCLIDiag.checks.first { $0.name == "keychain" }?.status, .pass)
    XCTAssertEqual(bareCLIDiag.checks.first { $0.name == "keychain" }?.code, "verified_via_extension_xpc")

    // If Keychain fails in extension OR extension reports supportsSyncingTrash = true -> fails!
    xpcClient.diagnosticsResponse = XPCExtensionDiagnosticsResponse(
      ok: true,
      appGroupOk: true,
      keychainOk: false,
      supportsSyncingTrash: true,
      lastError: nil
    )
    let failedReport = await controlPlane.diagnostics()
    XCTAssertFalse(failedReport.overallOk)
    XCTAssertEqual(failedReport.checks.first { $0.name == "keychain" }?.status, .fail)
    XCTAssertEqual(failedReport.checks.first { $0.name == "extension_xpc" }?.status, .fail)

    // `openUI(tab:itemId:)` persists OpenUIRequest AND launches custom URL scheme `outpost-drive://open-ui?...`.
    let openResult = try controlPlane.openUI(tab: .conflicts, itemId: "item-99")
    XCTAssertTrue(openResult.launchedApp)
    XCTAssertEqual(opener.openedURLs, [openResult.wakeURL])
    let parsed = OutpostDriveCustomURL.parse(openResult.wakeURL)
    XCTAssertEqual(parsed, .openUI(tab: .conflicts, requestId: openResult.request.requestId, itemId: "item-99"))

    // Companion app consumes the pending request exactly once.
    let consumed = try controlPlane.consumePendingOpenUIRequest()
    XCTAssertEqual(consumed?.tab, .conflicts)
    XCTAssertEqual(consumed?.itemId, "item-99")
    XCTAssertNil(try controlPlane.consumePendingOpenUIRequest())
  }

  func testStatusInheritsPersistedSSEStateForCLIObserverButUsesLiveStateForCompanionApp() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let config = OutpostDriveMacConfig(teamID: "89YC3TME7T", appBundleID: "com.tumbleweedlabs.outpost.drive")
    let credStorage = InMemoryCredentialStorage()
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: config, client: domainClient)

    let appPlane = DriveControlPlane(
      config: config,
      layout: layout,
      authStore: authStore,
      domainController: domainController,
      sseConnectedProvider: { true }
    )
    let appStatus = await appPlane.status()
    XCTAssertTrue(appStatus.sseConnected)

    // Non-SSE observer (CLI) inherits persisted sseConnected == true for the same active account.
    let cliPlane = DriveControlPlane(
      config: config,
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )
    let cliStatus = await cliPlane.status()
    XCTAssertTrue(cliStatus.sseConnected)

    // Companion app with disconnected live SSE MUST NOT OR with stale persisted true.
    let disconnectedAppPlane = DriveControlPlane(
      config: config,
      layout: layout,
      authStore: authStore,
      domainController: domainController,
      sseConnectedProvider: { false }
    )
    let disconnectedStatus = await disconnectedAppPlane.status()
    XCTAssertFalse(disconnectedStatus.sseConnected)

    // Non-SSE observer (CLI) MUST treat a dead companion app PID as disconnected (crash safety).
    let deadPidSnapshot = DriveStatusSnapshot(
      capturedAt: "2026-12-24T12:00:00Z",
      account: appStatus.account,
      connectionState: .synced,
      mountpoint: appStatus.mountpoint,
      sseConnected: true,
      sseOwnerPid: 999_999,
      isPaused: false
    )
    try StatusSnapshotStore(layout: layout).write(deadPidSnapshot)
    let afterCrashStatus = await cliPlane.status()
    XCTAssertFalse(afterCrashStatus.sseConnected, "Dead companion app PID must not report stale sseConnected=true")
  }

  func testStatusReflectsInProgressWipeMountAndPendingLockWithoutSignedOutFlicker() async throws {
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let config = OutpostDriveMacConfig(teamID: "89YC3TME7T", appBundleID: "com.tumbleweedlabs.outpost.drive")
    let credStorage = InMemoryCredentialStorage()
    let authStore = makeSignedInAuthStore(layout: layout, credStorage: credStorage)
    let domainClient = MockFileProviderDomainManagerClient()
    let domainController = DriveDomainLifecycleController(config: config, client: domainClient)
    _ = try await domainController.registerDomain()

    let controlPlane = DriveControlPlane(
      config: config,
      layout: layout,
      authStore: authStore,
      domainController: domainController
    )

    // Mid-lock: credentials cleared by OutpostAuthStoreCore while PendingRevocationMarker(.lock) is present.
    try authStore.setPendingRevocationMarker(
      PendingRevocationMarker(
        action: .lock,
        instanceUrl: "https://outpost.example.com",
        familyId: "fam-ctrl",
        userId: "usr-ctrl",
        errorCode: "invalid_grant",
        message: "Signed out remotely",
        recordedAt: "2026-12-24T12:00:00Z"
      )
    )
    try authStore.clearCredentials()
    let midLockStatus = await controlPlane.status()
    XCTAssertEqual(midLockStatus.connectionState, .syncing, "In-progress .lock teardown must neither flicker .signedOut nor report .locked before controlStateStore commits")

    // Mid-wipe: credentials cleared while domain is still mounted and PendingRevocationMarker(.wipe) is present.
    try authStore.setPendingRevocationMarker(
      PendingRevocationMarker(
        action: .wipe,
        instanceUrl: "https://outpost.example.com",
        familyId: "fam-ctrl",
        userId: "usr-ctrl",
        errorCode: "device_revoked",
        message: "Device revoked",
        recordedAt: "2026-12-24T12:00:01Z"
      )
    )
    let midWipeStatus = await controlPlane.status()
    XCTAssertEqual(midWipeStatus.connectionState, .syncing, "In-progress .wipe teardown must not report .signedOut before durable stores and domain teardown finish")
    XCTAssertNotNil(midWipeStatus.mountpoint, "Mid-wipe status must reflect live domain mount until domain teardown completes")

    // Once domain is removed and pending marker cleared, status cleanly reports unmounted signed_out.
    _ = try await domainController.removeDomainIfPresent(mode: .removeAll)
    try authStore.clearPendingRevocationMarker()
    let postWipeStatus = await controlPlane.status()
    XCTAssertEqual(postWipeStatus.connectionState, .signedOut)
    XCTAssertNil(postWipeStatus.mountpoint)
  }

  private func makeSignedInAuthStore(
    layout: OutpostDriveAppGroupLayout,
    credStorage: InMemoryCredentialStorage
  ) -> OutpostAuthStoreCore {
    let authDir = layout.authStoreDirectoryURL
    let store = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: authDir),
      credentialStorage: credStorage,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: authDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: authDir),
      sharedMetadataStorage: FileSharedMetadataStorage(
        directoryURL: layout.containerURL.appendingPathComponent(FileSharedMetadataStorage.directoryName, isDirectory: true)
      ),
      pendingRevocationStorage: FilePendingRevocationMarkerStorage(directoryURL: authDir),
      appGroupDirectoryURL: authDir
    )
    try? store.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: "https://outpost.example.com",
        clientId: "outpost-drive",
        familyId: "fam-ctrl",
        refreshToken: "ref-ctrl",
        accessToken: "acc-ctrl",
        accessExpiresAt: OutpostAuthStoreCore.formatISO8601(Date().addingTimeInterval(3600))
      ),
      userId: "usr-ctrl"
    )
    return store
  }
}
