import FileProvider
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import XCTest
@testable import OutpostDriveAppUI

final class AppRuntimeAndURLRoutingTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-app-runtime-\(UUID().uuidString.lowercased())", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: tempDir)
  }

  func testMountpointPathValidatorAcceptsChildrenAndRejectsPathsOutsideDrive() throws {
    let mount = tempDir.appendingPathComponent("OutpostDrive-OutpostDrive", isDirectory: true)
    let docs = mount.appendingPathComponent("Projects/Q4", isDirectory: true)
    let siblingPrefix = tempDir.appendingPathComponent("OutpostDrive-OutpostDrive-Other/Secret", isDirectory: true)
    try FileManager.default.createDirectory(at: docs, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: siblingPrefix, withIntermediateDirectories: true)

    XCTAssertEqual(
      DriveMountpointPathValidator.relativePath(of: docs, insideMountpoint: mount),
      "Projects/Q4"
    )
    XCTAssertNil(
      DriveMountpointPathValidator.relativePath(of: siblingPrefix, insideMountpoint: mount),
      "Sibling folder sharing a string prefix must not pass mountpoint scoping."
    )
    XCTAssertNil(
      DriveMountpointPathValidator.relativePath(of: mount, insideMountpoint: mount, allowRoot: false),
      "Root folder itself should be rejected when allowRoot is false."
    )
    XCTAssertEqual(
      DriveMountpointPathValidator.relativePath(of: mount, insideMountpoint: mount, allowRoot: true),
      ""
    )
  }

  @MainActor
  func testRuntimeStartReconcilesLaunchAtLoginSignalsWorkingSetAndDrainsShareHandoffsAndOpenUI() async throws {
    let harness = try TestRuntimeHarness.make(tempDir: tempDir, signedIn: true)
    defer { harness.runtime.stop() }

    // Seed a queued Copy Share Link handoff BEFORE launch (simulating Finder action while closed).
    let handoff = ShareLinkClipboardHandoffRecord(
      handoffId: "handoff-launch-1",
      itemId: "item-1",
      itemName: "Roadmap.pdf",
      shareId: "share-1",
      shareUrl: "https://outpost.example.com/s/launchtoken",
      createdAt: "2026-12-24T11:59:00Z",
      expiresAt: "2026-12-24T12:15:00Z"
    )
    try harness.handoffStore.enqueue(handoff, now: "2026-12-24T11:59:00Z")

    // Seed a pending CLI open-ui request BEFORE launch.
    let openReq = OpenUIRequest(
      requestId: "req-1",
      tab: .conflicts,
      itemId: "conflict-42",
      requestedAt: "2026-12-24T11:59:30Z"
    )
    try harness.openUIStore.writeRequest(openReq)

    let workingSetSignaled = expectation(description: "Immediate .workingSet signal on launch")
    workingSetSignaled.assertForOverFulfill = false
    let handoffCopied = expectation(description: "Queued Copy Share Link copied to pasteboard")
    handoffCopied.assertForOverFulfill = false
    let openUIReceived = expectation(description: "Pending open-ui request delivered")

    harness.domainClient.onSignal = { identifier in
      if identifier == .workingSet {
        workingSetSignaled.fulfill()
      }
    }
    harness.pasteboard.onCopy = { value in
      if value == "https://outpost.example.com/s/launchtoken" {
        handoffCopied.fulfill()
      }
    }

    var receivedTab: OpenUITab?
    var receivedItemId: String?
    harness.runtime.onOpenUIRequested = { tab, itemId in
      receivedTab = tab
      receivedItemId = itemId
      openUIReceived.fulfill()
    }

    harness.runtime.start()

    await fulfillment(of: [workingSetSignaled, handoffCopied, openUIReceived], timeout: 5.0)
    XCTAssertEqual(harness.launchAtLoginService.registerCalls, 1)
    XCTAssertEqual(receivedTab, .conflicts)
    XCTAssertEqual(receivedItemId, "conflict-42")
    XCTAssertEqual(harness.openUIStore.load()?.consumedAt != nil, true)
  }

  @MainActor
  func testHandleIncomingCustomURLRoutesCopyShareLinkAndOpenUI() async throws {
    let harness = try TestRuntimeHarness.make(tempDir: tempDir, signedIn: true)
    defer { harness.runtime.stop() }

    let handoff = ShareLinkClipboardHandoffRecord(
      handoffId: "handoff-url-1",
      itemId: "item-2",
      itemName: "Budget.xlsx",
      shareId: "share-2",
      shareUrl: "https://outpost.example.com/s/urltoken",
      createdAt: "2026-12-24T12:00:00Z",
      expiresAt: "2026-12-24T12:30:00Z"
    )
    try harness.handoffStore.enqueue(handoff, now: "2026-12-24T12:00:00Z")

    let copyURL = try XCTUnwrap(
      OutpostDriveCustomURL.copyShareLinkURL(scheme: harness.config.urlScheme, handoffId: "handoff-url-1")
    )
    let handledCopy = await harness.runtime.handleIncomingURL(copyURL)
    XCTAssertTrue(handledCopy)
    XCTAssertEqual(harness.pasteboard.copiedStrings, ["https://outpost.example.com/s/urltoken"])

    var openedTabs: [(OpenUITab, String?)] = []
    harness.runtime.onOpenUIRequested = { tab, itemId in
      openedTabs.append((tab, itemId))
    }

    let openURL = try XCTUnwrap(
      OutpostDriveCustomURL.openUIURL(
        scheme: harness.config.urlScheme,
        tab: .conflicts,
        requestId: "req-url-1",
        itemId: "hold-99"
      )
    )
    let handledOpen = await harness.runtime.handleIncomingURL(openURL)
    XCTAssertTrue(handledOpen)
    XCTAssertEqual(openedTabs.count, 1)
    XCTAssertEqual(openedTabs.first?.0, .conflicts)
    XCTAssertEqual(openedTabs.first?.1, "hold-99")
  }

  @MainActor
  func testRuntimeStartRepairsMissingFinderDomainAndUpdatesIconOnNetworkDrop() async throws {
    let harness = try TestRuntimeHarness.make(tempDir: tempDir, signedIn: true)
    defer { harness.runtime.stop() }

    // Simulate missing Finder domain after sign-in (H3).
    harness.domainClient.registeredDomains = []
    let domainRepaired = expectation(description: "Missing domain repaired on launch")
    domainRepaired.assertForOverFulfill = false
    harness.domainClient.onAddDomain = { domain in
      if !domain.supportsSyncingTrash {
        domainRepaired.fulfill()
      }
    }

    let wentOffline = expectation(description: "Status updates immediately on network drop")
    wentOffline.assertForOverFulfill = false
    let cameOnline = expectation(description: "Status updates immediately on network restore")
    cameOnline.assertForOverFulfill = false

    harness.runtime.onStatusUpdated = { snapshot in
      if snapshot.connectionState == .offline {
        wentOffline.fulfill()
      } else if snapshot.connectionState == .synced {
        cameOnline.fulfill()
      }
    }

    harness.runtime.start()
    await fulfillment(of: [domainRepaired], timeout: 5.0)
    XCTAssertEqual(harness.domainClient.registeredDomains.count, 1)
    XCTAssertEqual(harness.domainClient.registeredDomains.first?.supportsSyncingTrash, false)

    // Drop network -> menu-bar status immediately publishes .offline (H4).
    harness.networkMonitor.simulateChange(.unsatisfied)
    await fulfillment(of: [wentOffline], timeout: 5.0)

    // Restore network -> menu-bar status immediately publishes .synced (H4).
    harness.networkMonitor.simulateChange(.satisfied)
    await fulfillment(of: [cameOnline], timeout: 5.0)
  }

  @MainActor
  func testBrowserSignInSurvivesPopoverCloseTeardown() async throws {
    let harness = try TestRuntimeHarness.make(tempDir: tempDir, signedIn: false)
    defer { harness.runtime.stop() }

    var vm: OfflineManagerViewModel? = OfflineManagerViewModel(runtime: harness.runtime)
    vm?.signInInstanceURL = "https://outpost.example.com"
    vm?.startBrowserSignIn()
    XCTAssertTrue(harness.runtime.browserSignInState.isSigningIn)

    // Simulate `.transient` popover closing when the browser takes focus (H2).
    vm?.cancelTransientTasks()
    vm = nil

    XCTAssertTrue(
      harness.runtime.browserSignInState.isSigningIn,
      "Closing the popover when the browser opens must NOT cancel an active OAuth sign-in."
    )
    harness.runtime.cancelBrowserSignIn()
    XCTAssertFalse(harness.runtime.browserSignInState.isSigningIn)
  }

  @MainActor
  func testSystemWorkspaceOpenerBracketsSecurityScopeAndRefusesUnreadableUnscopedFallback() {
    let mountURL = tempDir.appendingPathComponent("OutpostDrive-OutpostDrive", isDirectory: true)
    let scopedEvents = LockedEventRecorder()

    // 1. Security-scoped File Provider URL: startAccessing before open, stopAccessing after, propagate Bool.
    let scopedAccessor = RecordingSecurityAccessor(grantAccess: true) { event in
      scopedEvents.append(event)
    }
    let scopedOpener = SystemDriveWorkspaceOpener(
      securityAccessor: scopedAccessor,
      workspaceOpen: { url in
        scopedEvents.append("open:\(url.lastPathComponent)")
        return true
      },
      isReadable: { _ in false }
    )
    XCTAssertTrue(scopedOpener.openInFinder(url: mountURL))
    XCTAssertEqual(
      scopedEvents.snapshot(),
      ["start:OutpostDrive-OutpostDrive", "open:OutpostDrive-OutpostDrive", "stop:OutpostDrive-OutpostDrive"]
    )

    // 2. Unscoped but readable folder (e.g. App Group preserved-dirty folder): opens directly.
    let readableEvents = LockedEventRecorder()
    let unscopedAccessor = RecordingSecurityAccessor(grantAccess: false) { event in
      readableEvents.append(event)
    }
    let readableOpener = SystemDriveWorkspaceOpener(
      securityAccessor: unscopedAccessor,
      workspaceOpen: { url in
        readableEvents.append("open:\(url.lastPathComponent)")
        return true
      },
      isReadable: { _ in true }
    )
    XCTAssertTrue(readableOpener.openInFinder(url: mountURL))
    XCTAssertEqual(readableEvents.snapshot(), ["open:OutpostDrive-OutpostDrive"])

    // 3. Unscoped AND unreadable fallback (stale cached mountpoint outside sandbox): returns false without calling open.
    let deniedEvents = LockedEventRecorder()
    let deniedOpener = SystemDriveWorkspaceOpener(
      securityAccessor: unscopedAccessor,
      workspaceOpen: { url in
        deniedEvents.append("open:\(url.lastPathComponent)")
        return true
      },
      isReadable: { _ in false }
    )
    XCTAssertFalse(deniedOpener.openInFinder(url: mountURL))
    XCTAssertTrue(deniedEvents.snapshot().isEmpty)
  }

  @MainActor
  func testAttemptRestorePreservedDirtyFilesBalancesSecurityScopedAccessOnPendingAndRestoredPaths() async throws {
    let missingMount = tempDir.appendingPathComponent("MissingMount", isDirectory: true)
    let events = LockedEventRecorder()
    let accessor = RecordingSecurityAccessor(grantAccess: true) { event in
      events.append(event)
    }
    let harness = try TestRuntimeHarness.make(
      tempDir: tempDir,
      signedIn: true,
      mountpointURL: missingMount,
      createMountpointDirectory: false,
      securityAccessor: accessor
    )
    defer { harness.runtime.stop() }

    // Seed a preserved-dirty folder + unlocked ControlState pointer.
    let preservedDir = harness.layout.preservedDirtyDirectoryURL
      .appendingPathComponent("batch-1", isDirectory: true)
    try FileManager.default.createDirectory(at: preservedDir, withIntermediateDirectories: true)
    try Data("unsaved-note".utf8).write(to: preservedDir.appendingPathComponent("Draft.md"))
    try harness.controlStateStore.setLockState(
      DriveAccountLockState(
        isLocked: false,
        preservedDirtyPath: preservedDir.path
      ),
      now: "2026-12-24T12:00:00Z"
    )

    // 1. Mountpoint does not exist yet -> pending banner, balanced start/stop on MissingMount.
    let pendingBanner = await harness.runtime.attemptRestorePreservedDirtyFiles()
    XCTAssertEqual(pendingBanner?.isPending, true)
    XCTAssertEqual(
      events.snapshot(),
      ["start:MissingMount", "stop:MissingMount"]
    )

    // 2. Mountpoint exists -> restores file and balances every start/stop cleanly.
    try FileManager.default.createDirectory(at: missingMount, withIntermediateDirectories: true)
    events.clear()
    let restoredBanner = await harness.runtime.attemptRestorePreservedDirtyFiles()
    XCTAssertEqual(restoredBanner?.isPending, false)
    XCTAssertEqual(restoredBanner?.restoredCount, 1)
    XCTAssertTrue(FileManager.default.fileExists(atPath: missingMount.appendingPathComponent("Draft.md").path))
    let recorded = events.snapshot()
    XCTAssertEqual(recorded.first, "start:MissingMount")
    XCTAssertEqual(recorded.last, "stop:MissingMount")
    XCTAssertEqual(
      recorded.filter { $0 == "start:MissingMount" }.count,
      recorded.filter { $0 == "stop:MissingMount" }.count
    )
  }
}

private final class LockedEventRecorder: @unchecked Sendable {
  private let lock = NSLock()
  private var events: [String] = []

  func append(_ event: String) {
    lock.withLock { events.append(event) }
  }

  func clear() {
    lock.withLock { events.removeAll() }
  }

  func snapshot() -> [String] {
    lock.withLock { events }
  }
}

private final class RecordingSecurityAccessor: SecurityScopedResourceAccessing, @unchecked Sendable {
  private let grantAccess: Bool
  private let onEvent: @Sendable (String) -> Void

  init(grantAccess: Bool, onEvent: @escaping @Sendable (String) -> Void) {
    self.grantAccess = grantAccess
    self.onEvent = onEvent
  }

  func startAccessing(_ url: URL) -> Bool {
    if grantAccess {
      onEvent("start:\(url.lastPathComponent)")
      return true
    }
    return false
  }

  func stopAccessing(_ url: URL) {
    onEvent("stop:\(url.lastPathComponent)")
  }

  func createBookmarkData(for url: URL) -> Data? {
    nil
  }

  func resolveBookmarkData(_ data: Data) -> URL? {
    nil
  }
}

// MARK: - Deterministic Shared Test Doubles

final class TestRuntimeHarness {
  let config: OutpostDriveMacConfig
  let layout: OutpostDriveAppGroupLayout
  let authStore: OutpostAuthStoreCore
  let customCAStore: OutpostDriveCustomCAStore
  let preferencesStore: DrivePreferencesStore
  let controlStateStore: ControlStateStore
  let handoffStore: ShareLinkHandoffStore
  let openUIStore: OpenUIRequestStore
  let domainClient: StubDomainManagerClient
  let materializedClient: StubMaterializedClient
  let networkMonitor: StubNetworkMonitor
  let pasteboard: StubPasteboardWriter
  let notifications: StubNotificationPoster
  let launchAtLoginService: StubLaunchAtLoginService
  let workspace: StubWorkspaceOpener
  let filePanels: StubFilePanelPresenter
  let runtime: OutpostDriveAppRuntime

  @MainActor
  static func make(
    tempDir: URL,
    signedIn: Bool,
    instanceUrl: String = "https://outpost.example.com",
    userId: String = "user-1",
    mountpointURL: URL? = nil,
    createMountpointDirectory: Bool = true,
    securityAccessor: SecurityScopedResourceAccessing = SystemSecurityScopedResourceAccessor(),
    httpClientOverride: FileProviderHttpClient? = nil
  ) throws -> TestRuntimeHarness {
    let config = OutpostDriveMacConfig(
      teamID: "89YC3TME7T",
      appBundleID: "com.tumbleweedlabs.outpost.drive.test"
    )
    let layout = OutpostDriveAppGroupLayout(containerURL: tempDir)
    let credStorage = InMemoryCredentialStorage()
    let authDir = layout.authStoreDirectoryURL
    let authStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: authDir),
      credentialStorage: credStorage,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: authDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: authDir),
      sharedMetadataStorage: FileSharedMetadataStorage(
        directoryURL: layout.containerURL.appendingPathComponent(FileSharedMetadataStorage.directoryName, isDirectory: true)
      ),
      pendingRevocationStorage: FilePendingRevocationMarkerStorage(directoryURL: authDir),
      httpClient: StubAuthHttpClient(),
      appGroupDirectoryURL: authDir
    )
    if signedIn {
      try authStore.saveCredentials(
        AuthCredentialRecord(
          instanceUrl: instanceUrl,
          clientId: OutpostClientProfile.drive.clientId,
          familyId: "fam-1",
          refreshToken: "test-refresh-token",
          accessToken: "test-access-token",
          accessExpiresAt: "2099-01-01T00:00:00Z"
        ),
        userId: userId
      )
    }

    let customCAStore = OutpostDriveCustomCAStore(layout: layout)
    let preferencesStore = DrivePreferencesStore(layout: layout)
    let controlStateStore = ControlStateStore(layout: layout)
    let handoffStore = ShareLinkHandoffStore(layout: layout)
    let openUIStore = OpenUIRequestStore(layout: layout)

    let resolvedMount = mountpointURL ?? tempDir.appendingPathComponent("Mount-OutpostDrive", isDirectory: true)
    if createMountpointDirectory {
      try FileManager.default.createDirectory(at: resolvedMount, withIntermediateDirectories: true)
    }

    let domainClient = StubDomainManagerClient(mountpointURL: resolvedMount)
    let materializedClient = StubMaterializedClient()
    let networkMonitor = StubNetworkMonitor(initial: .satisfied)
    let pasteboard = StubPasteboardWriter()
    let notifications = StubNotificationPoster()
    let launchAtLoginService = StubLaunchAtLoginService()
    let workspace = StubWorkspaceOpener()
    let filePanels = StubFilePanelPresenter()

    let offlineSessionFactory = OutpostURLSessionFactory(
      protocolClasses: [OfflineFailingURLProtocol.self]
    )

    let fixedNow = OutpostISO8601.parse("2026-12-24T12:00:00Z") ?? Date()
    let runtime = try OutpostDriveAppRuntime(
      config: config,
      layout: layout,
      authStore: authStore,
      domainManagerClient: domainClient,
      materializedClient: materializedClient,
      xpcClient: nil,
      sseTransport: IdleStubSSETransport(),
      networkMonitor: networkMonitor,
      pasteboard: pasteboard,
      notificationPoster: notifications,
      launchAtLoginManager: launchAtLoginService,
      workspaceOpener: workspace,
      filePanelPresenter: filePanels,
      urlOpener: NoOpDriveURLOpener(),
      securityAccessor: securityAccessor,
      httpClientOverride: httpClientOverride,
      sessionFactoryOverride: offlineSessionFactory,
      revokeHttpClientOverride: StubAuthHttpClient(),
      appBundleURL: tempDir.appendingPathComponent("Outpost Drive.app", isDirectory: true),
      appVersion: "0.1.0",
      clock: { fixedNow }
    )

    return TestRuntimeHarness(
      config: config,
      layout: layout,
      authStore: authStore,
      customCAStore: customCAStore,
      preferencesStore: preferencesStore,
      controlStateStore: controlStateStore,
      handoffStore: handoffStore,
      openUIStore: openUIStore,
      domainClient: domainClient,
      materializedClient: materializedClient,
      networkMonitor: networkMonitor,
      pasteboard: pasteboard,
      notifications: notifications,
      launchAtLoginService: launchAtLoginService,
      workspace: workspace,
      filePanels: filePanels,
      runtime: runtime
    )
  }

  private init(
    config: OutpostDriveMacConfig,
    layout: OutpostDriveAppGroupLayout,
    authStore: OutpostAuthStoreCore,
    customCAStore: OutpostDriveCustomCAStore,
    preferencesStore: DrivePreferencesStore,
    controlStateStore: ControlStateStore,
    handoffStore: ShareLinkHandoffStore,
    openUIStore: OpenUIRequestStore,
    domainClient: StubDomainManagerClient,
    materializedClient: StubMaterializedClient,
    networkMonitor: StubNetworkMonitor,
    pasteboard: StubPasteboardWriter,
    notifications: StubNotificationPoster,
    launchAtLoginService: StubLaunchAtLoginService,
    workspace: StubWorkspaceOpener,
    filePanels: StubFilePanelPresenter,
    runtime: OutpostDriveAppRuntime
  ) {
    self.config = config
    self.layout = layout
    self.authStore = authStore
    self.customCAStore = customCAStore
    self.preferencesStore = preferencesStore
    self.controlStateStore = controlStateStore
    self.handoffStore = handoffStore
    self.openUIStore = openUIStore
    self.domainClient = domainClient
    self.materializedClient = materializedClient
    self.networkMonitor = networkMonitor
    self.pasteboard = pasteboard
    self.notifications = notifications
    self.launchAtLoginService = launchAtLoginService
    self.workspace = workspace
    self.filePanels = filePanels
    self.runtime = runtime
  }
}

final class InMemoryCredentialStorage: CredentialStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var record: AuthCredentialRecord?

  func read() -> CredentialReadResult {
    lock.withLock {
      if let record { return .ok(record) }
      return .empty
    }
  }

  func save(_ record: AuthCredentialRecord) throws {
    lock.withLock { self.record = record }
  }

  func clear() throws {
    lock.withLock { self.record = nil }
  }
}

final class StubAuthHttpClient: AuthHttpClient, @unchecked Sendable {
  func postForm(
    url: URL,
    headers: [String: String],
    formFields: [(String, String)],
    cancelToken: RefreshCancelToken?
  ) throws -> AuthHttpResponse {
    AuthHttpResponse(statusCode: 200, body: Data("{}".utf8))
  }
}

final class StubDomainManagerClient: FileProviderDomainManagerClient, @unchecked Sendable {
  private let lock = NSLock()
  var mountpointURL: URL
  var pendingHint: Int = 0
  var registeredDomains: [DriveDomainSummary] = []
  var signaledContainers: [NSFileProviderItemIdentifier] = []
  var removedModes: [DriveDomainRemovalMode] = []
  var preserveDirtyReturnURL: URL?
  var onSignal: (@Sendable (NSFileProviderItemIdentifier) -> Void)?
  var onAddDomain: (@Sendable (NSFileProviderDomain) -> Void)?

  init(mountpointURL: URL) {
    self.mountpointURL = mountpointURL
    self.registeredDomains = [
      DriveDomainSummary(
        identifier: "com.tumbleweedlabs.outpost.drive.test.domain",
        displayName: "Outpost Drive",
        supportsSyncingTrash: false,
        userEnabled: true,
        isDisconnected: false,
        isHidden: false
      ),
    ]
  }

  func domains() async throws -> [DriveDomainSummary] {
    lock.withLock { registeredDomains }
  }

  func addDomain(_ domain: NSFileProviderDomain) async throws {
    let cb = lock.withLock { () -> (@Sendable (NSFileProviderDomain) -> Void)? in
      registeredDomains.removeAll { $0.identifier == domain.identifier.rawValue }
      registeredDomains.append(
        DriveDomainSummary(
          identifier: domain.identifier.rawValue,
          displayName: domain.displayName,
          supportsSyncingTrash: domain.supportsSyncingTrash,
          userEnabled: true,
          isDisconnected: false,
          isHidden: false
        )
      )
      return onAddDomain
    }
    cb?(domain)
  }

  func disconnect(
    domain: NSFileProviderDomain,
    reason: String,
    options: NSFileProviderManager.DisconnectionOptions
  ) async throws {}

  func reconnect(domain: NSFileProviderDomain) async throws {}

  func remove(domain: NSFileProviderDomain, mode: DriveDomainRemovalMode) async throws -> URL? {
    lock.withLock {
      removedModes.append(mode)
      registeredDomains.removeAll { $0.identifier == domain.identifier.rawValue }
      return mode == .preserveDirtyUserData ? preserveDirtyReturnURL : nil
    }
  }

  func waitForStabilization(domain: NSFileProviderDomain) async throws {}

  func userVisibleURL(
    for itemIdentifier: NSFileProviderItemIdentifier,
    domain: NSFileProviderDomain
  ) async throws -> URL {
    lock.withLock { mountpointURL }
  }

  func signalEnumerator(
    for containerItemIdentifier: NSFileProviderItemIdentifier,
    domain: NSFileProviderDomain
  ) async throws {
    let cb = lock.withLock { () -> (@Sendable (NSFileProviderItemIdentifier) -> Void)? in
      signaledContainers.append(containerItemIdentifier)
      return onSignal
    }
    cb?(containerItemIdentifier)
  }

  func signalErrorResolved(_ error: Error, domain: NSFileProviderDomain) async throws {}

  func pendingItemsHintCount(domain: NSFileProviderDomain) async throws -> Int {
    lock.withLock { pendingHint }
  }
}

final class StubMaterializedClient: FileProviderMaterializedAndEvictionClient, @unchecked Sendable {
  private let lock = NSLock()
  var materialized: [MaterializedItemSummary] = []
  var pendingResult = PendingItemsEnumerationResult()
  var uploadProgress: Progress?
  var downloadProgress: Progress?
  var evictedIds: [String] = []
  var evictionErrorsById: [String: Error] = [:]

  func enumerateMaterializedItems(domain: NSFileProviderDomain) async throws -> [MaterializedItemSummary] {
    lock.withLock { materialized }
  }

  func enumeratePendingItems(domain: NSFileProviderDomain) async throws -> PendingItemsEnumerationResult {
    lock.withLock { pendingResult }
  }

  func globalProgress(for kind: Progress.FileOperationKind, domain: NSFileProviderDomain) throws -> Progress? {
    lock.withLock {
      if kind == .uploading { return uploadProgress }
      if kind == .downloading { return downloadProgress }
      return nil
    }
  }

  func evictItem(identifier: NSFileProviderItemIdentifier, domain: NSFileProviderDomain) async throws {
    try lock.withLock {
      if let err = evictionErrorsById[identifier.rawValue] {
        throw err
      }
      evictedIds.append(identifier.rawValue)
      materialized.removeAll { $0.itemIdentifier == identifier.rawValue }
    }
  }
}

final class StubPasteboardWriter: DrivePasteboardWriting, @unchecked Sendable {
  private let lock = NSLock()
  private var _copied: [String] = []
  var onCopy: (@Sendable (String) -> Void)?

  var copiedStrings: [String] { lock.withLock { _copied } }

  @discardableResult
  func copyString(_ value: String) -> Bool {
    let cb = lock.withLock { () -> (@Sendable (String) -> Void)? in
      _copied.append(value)
      return onCopy
    }
    cb?(value)
    return true
  }
}

final class StubNotificationPoster: DriveUserNotificationPosting, @unchecked Sendable {
  private let lock = NSLock()
  private var _posted: [String] = []
  var postedHandoffIds: [String] { lock.withLock { _posted } }

  func postShareLinkCopiedNotification(itemName: String, shareURL: String, handoffId: String) async throws {
    lock.withLock { _posted.append(handoffId) }
  }
}

final class StubLaunchAtLoginService: LaunchAtLoginManaging, @unchecked Sendable {
  private let lock = NSLock()
  private var _status: LaunchAtLoginStatus = .notRegistered
  private var _registerCalls = 0
  private var _unregisterCalls = 0

  var status: LaunchAtLoginStatus { lock.withLock { _status } }
  var registerCalls: Int { lock.withLock { _registerCalls } }
  var unregisterCalls: Int { lock.withLock { _unregisterCalls } }

  func register() throws {
    lock.withLock {
      _registerCalls += 1
      _status = .enabled
    }
  }

  func unregister() throws {
    lock.withLock {
      _unregisterCalls += 1
      _status = .notRegistered
    }
  }
}

final class StubNetworkMonitor: NetworkPathMonitoring, @unchecked Sendable {
  private let lock = NSLock()
  private var _reachability: DriveNetworkReachability
  private var _onUpdate: (@Sendable (DriveNetworkReachability) -> Void)?

  init(initial: DriveNetworkReachability = .satisfied) {
    self._reachability = initial
  }

  var currentReachability: DriveNetworkReachability { lock.withLock { _reachability } }

  func start(onUpdate: @escaping @Sendable (DriveNetworkReachability) -> Void) {
    lock.withLock { _onUpdate = onUpdate }
  }

  func stop() {
    lock.withLock { _onUpdate = nil }
  }

  func simulateChange(_ next: DriveNetworkReachability) {
    let cb = lock.withLock { () -> (@Sendable (DriveNetworkReachability) -> Void)? in
      _reachability = next
      return _onUpdate
    }
    cb?(next)
  }
}

final class OfflineFailingURLProtocol: URLProtocol {
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func startLoading() {
    client?.urlProtocol(
      self,
      didFailWithError: URLError(.notConnectedToInternet)
    )
  }
  override func stopLoading() {}
}

final class IdleStubSSETransport: DriveSSETransport, @unchecked Sendable {
  func openStream(request: URLRequest) async throws -> DriveSSEStreamResponse {
    let stream = AsyncThrowingStream<Data, Error> { continuation in
      continuation.onTermination = { _ in }
    }
    return DriveSSEStreamResponse(statusCode: 200, headers: [:], bodyChunks: stream)
  }
}

@MainActor
final class StubWorkspaceOpener: DriveWorkspaceOpening {
  var openedFinderURLs: [URL] = []
  var openedFileURLs: [URL] = []
  var openedWebURLs: [URL] = []
  var quickLookURLs: [[URL]] = []

  func openInFinder(url: URL) -> Bool {
    openedFinderURLs.append(url)
    return true
  }

  func openFile(_ url: URL) -> Bool {
    openedFileURLs.append(url)
    return true
  }

  func openWebURL(_ url: URL) -> Bool {
    openedWebURLs.append(url)
    return true
  }

  func previewQuickLook(urls: [URL]) -> Bool {
    quickLookURLs.append(urls)
    return true
  }
}

@MainActor
final class StubFilePanelPresenter: DriveFilePanelPresenting {
  var nextFolderToPick: URL?
  var nextShareTargetToPick: URL?
  var nextCustomCAPEMToPick: URL?
  var nextCLIInstallDirToPick: URL?
  var nextSignOutExportDirToPick: URL?

  func pickFolderInsideDrive(mountpointURL: URL) async -> URL? { nextFolderToPick }
  func pickShareTarget(mountpointURL: URL, canChooseFiles: Bool, canChooseDirectories: Bool) async -> URL? {
    nextShareTargetToPick
  }
  func pickCustomCAPEMFile() async -> URL? { nextCustomCAPEMToPick }
  func pickCLIInstallDirectory() async -> URL? { nextCLIInstallDirToPick }
  func pickSignOutExportDirectory() async -> URL? { nextSignOutExportDirToPick }
}
