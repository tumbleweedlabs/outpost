import AppKit
import Darwin
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore
import QuickLookUI
import UniformTypeIdentifiers

// MARK: - Mountpoint Path Scoping Validator

/// Strictly validates whether a user-picked URL resides inside the active Outpost Drive
/// mountpoint using canonical path components (never naive string-prefix matching).
public enum DriveMountpointPathValidator {
  public static func relativePath(
    of candidateURL: URL,
    insideMountpoint mountpointURL: URL,
    allowRoot: Bool = false
  ) -> String? {
    let mountComponents = mountpointURL.resolvingSymlinksInPath().standardizedFileURL.pathComponents
    let targetComponents = candidateURL.resolvingSymlinksInPath().standardizedFileURL.pathComponents
    guard targetComponents.count >= mountComponents.count,
          Array(targetComponents.prefix(mountComponents.count)) == mountComponents else {
      return nil
    }
    let remainder = targetComponents.dropFirst(mountComponents.count)
    if remainder.isEmpty {
      return allowRoot ? "" : nil
    }
    return remainder.joined(separator: "/")
  }
}

// MARK: - Injectable Workspace & Native Panel Seams

@MainActor
public protocol DriveWorkspaceOpening: AnyObject {
  @discardableResult
  func openInFinder(url: URL) -> Bool
  @discardableResult
  func openFile(_ url: URL) -> Bool
  @discardableResult
  func openWebURL(_ url: URL) -> Bool
  @discardableResult
  func previewQuickLook(urls: [URL]) -> Bool
}

@MainActor
public protocol DriveFilePanelPresenting: AnyObject {
  func pickFolderInsideDrive(mountpointURL: URL) async -> URL?
  func pickShareTarget(mountpointURL: URL, canChooseFiles: Bool, canChooseDirectories: Bool) async -> URL?
  func pickCustomCAPEMFile() async -> URL?
  func pickCLIInstallDirectory() async -> URL?
  func pickSignOutExportDirectory() async -> URL?
}

private final class QuickLookPreviewDataSource: NSObject, QLPreviewPanelDataSource, QLPreviewPanelDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var items: [URL] = []

  func setItems(_ urls: [URL]) {
    lock.withLock { items = urls }
  }

  func clear() {
    lock.withLock { items = [] }
  }

  func numberOfPreviewItems(in panel: QLPreviewPanel!) -> Int {
    lock.withLock { items.count }
  }

  func previewPanel(_ panel: QLPreviewPanel!, previewItemAt index: Int) -> (any QLPreviewItem)! {
    lock.withLock {
      guard index >= 0 && index < items.count else { return nil }
      return items[index] as NSURL
    }
  }
}

private final class NotificationTokenBox: @unchecked Sendable {
  private let lock = NSLock()
  private var token: NSObjectProtocol?

  func setIfNeeded(_ create: () -> NSObjectProtocol) {
    lock.withLock {
      if token == nil {
        token = create()
      }
    }
  }

  deinit {
    let existing = lock.withLock { () -> NSObjectProtocol? in
      let old = token
      token = nil
      return old
    }
    if let existing {
      NotificationCenter.default.removeObserver(existing)
    }
  }
}

@MainActor
public final class SystemDriveWorkspaceOpener: NSObject, DriveWorkspaceOpening {
  private let quickLookDataSource = QuickLookPreviewDataSource()
  private let panelCloseToken = NotificationTokenBox()
  private let securityAccessor: SecurityScopedResourceAccessing
  private let workspaceOpen: (URL) -> Bool
  private let isReadable: (URL) -> Bool

  public init(
    securityAccessor: SecurityScopedResourceAccessing = SystemSecurityScopedResourceAccessor(),
    workspaceOpen: @escaping (URL) -> Bool = { NSWorkspace.shared.open($0) },
    isReadable: @escaping (URL) -> Bool = { FileManager.default.isReadableFile(atPath: $0.path) }
  ) {
    self.securityAccessor = securityAccessor
    self.workspaceOpen = workspaceOpen
    self.isReadable = isReadable
    super.init()
  }

  @discardableResult
  public func openInFinder(url: URL) -> Bool {
    let scoped = securityAccessor.startAccessing(url)
    defer { if scoped { securityAccessor.stopAccessing(url) } }
    if scoped || isReadable(url) {
      return workspaceOpen(url)
    }
    return false
  }

  @discardableResult
  public func openFile(_ url: URL) -> Bool {
    let scoped = securityAccessor.startAccessing(url)
    defer { if scoped { securityAccessor.stopAccessing(url) } }
    return workspaceOpen(url)
  }

  @discardableResult
  public func openWebURL(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http" else {
      return false
    }
    return NSWorkspace.shared.open(url)
  }

  @discardableResult
  public func previewQuickLook(urls: [URL]) -> Bool {
    let existing = urls.filter { FileManager.default.fileExists(atPath: $0.path) }
    guard !existing.isEmpty else { return false }
    quickLookDataSource.setItems(existing)
    guard let panel = QLPreviewPanel.shared() else {
      return existing.first.map { NSWorkspace.shared.open($0) } ?? false
    }
    panel.dataSource = quickLookDataSource
    panel.delegate = quickLookDataSource
    panelCloseToken.setIfNeeded {
      NotificationCenter.default.addObserver(
        forName: NSWindow.willCloseNotification,
        object: panel,
        queue: .main
      ) { [weak self, weak panel] _ in
        MainActor.assumeIsolated {
          if let panel, panel.dataSource === self?.quickLookDataSource {
            panel.dataSource = nil
            panel.delegate = nil
          }
          self?.quickLookDataSource.clear()
        }
      }
    }
    panel.reloadData()
    NSApplication.shared.activate(ignoringOtherApps: true)
    panel.makeKeyAndOrderFront(nil)
    return true
  }
}

@MainActor
public final class SystemDriveFilePanelPresenter: DriveFilePanelPresenting {
  public var onModalPanelStateChanged: ((Bool) -> Void)?

  public init(onModalPanelStateChanged: ((Bool) -> Void)? = nil) {
    self.onModalPanelStateChanged = onModalPanelStateChanged
  }

  public func pickFolderInsideDrive(mountpointURL: URL) async -> URL? {
    await runOpenPanel { panel in
      panel.title = "Make Folder Available Offline"
      panel.message = "Choose a folder inside Outpost Drive to keep Available Offline."
      panel.prompt = OutpostDriveVocabulary.availableOffline
      panel.canChooseFiles = false
      panel.canChooseDirectories = true
      panel.allowsMultipleSelection = false
      panel.canCreateDirectories = false
      panel.directoryURL = mountpointURL
    }
  }

  public func pickShareTarget(
    mountpointURL: URL,
    canChooseFiles: Bool,
    canChooseDirectories: Bool
  ) async -> URL? {
    await runOpenPanel { panel in
      panel.title = "Choose Item for Share Link"
      panel.message = "Choose a file or folder inside Outpost Drive to share."
      panel.prompt = "Choose"
      panel.canChooseFiles = canChooseFiles
      panel.canChooseDirectories = canChooseDirectories
      panel.allowsMultipleSelection = false
      panel.canCreateDirectories = false
      panel.directoryURL = mountpointURL
    }
  }

  public func pickCustomCAPEMFile() async -> URL? {
    await runOpenPanel { panel in
      panel.title = "Choose Custom CA Certificate"
      panel.message = "Select a PEM-encoded root CA certificate (.pem, .crt, or .cer)."
      panel.prompt = "Use Certificate"
      panel.canChooseFiles = true
      panel.canChooseDirectories = false
      panel.allowsMultipleSelection = false
      var types: [UTType] = [.x509Certificate]
      if let pem = UTType(filenameExtension: "pem") { types.append(pem) }
      if let crt = UTType(filenameExtension: "crt") { types.append(crt) }
      if let cer = UTType(filenameExtension: "cer") { types.append(cer) }
      panel.allowedContentTypes = types
    }
  }

  public func pickCLIInstallDirectory() async -> URL? {
    await runOpenPanel { panel in
      panel.title = "Install outpost-drive CLI"
      panel.message = "Choose a folder on your PATH (such as /usr/local/bin or ~/.local/bin) where the outpost-drive symlink will be created."
      panel.prompt = "Install Here"
      panel.canChooseFiles = false
      panel.canChooseDirectories = true
      panel.canCreateDirectories = true
      panel.allowsMultipleSelection = false
      let localBin = URL(fileURLWithPath: CLIInstallHelper.defaultInstallDirectory, isDirectory: true)
      if FileManager.default.fileExists(atPath: localBin.path) {
        panel.directoryURL = localBin
      }
    }
  }

  public func pickSignOutExportDirectory() async -> URL? {
    await runOpenPanel { panel in
      panel.title = "Export Unsaved Copies"
      panel.message = "Choose a folder outside Outpost Drive where unsaved files will be copied before signing out."
      panel.prompt = "Export Here"
      panel.canChooseFiles = false
      panel.canChooseDirectories = true
      panel.canCreateDirectories = true
      panel.allowsMultipleSelection = false
      panel.directoryURL = FileManager.default.urls(for: .desktopDirectory, in: .userDomainMask).first
    }
  }

  private func runOpenPanel(configure: (NSOpenPanel) -> Void) async -> URL? {
    onModalPanelStateChanged?(true)
    defer { onModalPanelStateChanged?(false) }
    NSApplication.shared.activate(ignoringOtherApps: true)
    let panel = NSOpenPanel()
    configure(panel)
    return await withCheckedContinuation { continuation in
      panel.begin { response in
        continuation.resume(returning: response == .OK ? panel.url : nil)
      }
    }
  }
}

public enum OutpostDriveAppStartupError: Error, Equatable, LocalizedError, Sendable {
  case appGroupUnavailable(appGroupID: String)

  public var errorDescription: String? {
    switch self {
    case .appGroupUnavailable(let groupID):
      return "Outpost Drive could not access its shared App Group container (\(groupID)). Reinstall Outpost Drive in /Applications and check provisioning entitlements."
    }
  }
}

public struct DriveBrowserSignInState: Equatable, Sendable {
  public let isSigningIn: Bool
  public let errorMessage: String?
  public let completedInstanceURL: String?

  public init(isSigningIn: Bool = false, errorMessage: String? = nil, completedInstanceURL: String? = nil) {
    self.isSigningIn = isSigningIn
    self.errorMessage = errorMessage
    self.completedInstanceURL = completedInstanceURL
  }
}

public struct PreservedDirtyRestoreBanner: Equatable, Sendable {
  public let isPending: Bool
  public let restoredCount: Int
  public let restoredRelativePaths: [String]
  public let preservedPath: String?
  public let message: String

  public init(
    isPending: Bool,
    restoredCount: Int = 0,
    restoredRelativePaths: [String] = [],
    preservedPath: String? = nil,
    message: String
  ) {
    self.isPending = isPending
    self.restoredCount = restoredCount
    self.restoredRelativePaths = restoredRelativePaths
    self.preservedPath = preservedPath
    self.message = message
  }
}

// MARK: - Persistent Companion App Runtime

/// Always-on background coordinator owned by `OutpostDriveAppDelegate` (independent of
/// the lazily instantiated popover view lifecycle) orchestrating `OutpostDriveMacCore`
/// services, Launch at Login, live SSE, `NWPathMonitor`, Copy Share Link hand-offs,
/// `open-ui` CLI requests, and passive daily update checks.
@MainActor
public final class OutpostDriveAppRuntime {
  public let config: OutpostDriveMacConfig
  public let layout: OutpostDriveAppGroupLayout
  public let authStore: OutpostAuthStoreCore
  public let customCAStore: OutpostDriveCustomCAStore
  public let preferencesStore: DrivePreferencesStore
  public let controlStateStore: ControlStateStore
  public let statusSnapshotStore: StatusSnapshotStore
  public let availableOfflineMarksStore: AvailableOfflineMarksStore
  public let trashHoldStore: TrashHoldStore
  public let conflictResolutionIntentStore: ConflictResolutionIntentStore
  public let shareLinkHandoffStore: ShareLinkHandoffStore
  public let openUIRequestStore: OpenUIRequestStore
  public let conflictHandoffStore: FileProviderConflictHandoffStore
  public let fileProviderStateStore: FileProviderStateStore
  public let updateCheckStateStore: DriveUpdateCheckStateStore

  public let domainController: DriveDomainLifecycleController
  public let httpClient: DriveAuthenticatedHTTPClient
  public let serverMetaChecker: DriveServerMetaChecker
  public let controlPlane: DriveControlPlane
  public let diskUsageService: DriveDiskUsageAndProgressService
  public let offlineService: DriveOfflineAndEvictionService
  public let conflictService: DriveConflictResolutionService
  public let shareLinkService: DriveShareLinkService
  public let shareLinkHandoffReceiver: DriveShareLinkHandoffReceiver
  public let oauthService: DriveOAuthService
  public let revocationCoordinator: DriveRevocationCoordinator
  public let signOutCoordinator: DriveSignOutCoordinator
  public let updateChecker: DriveUpdateChecker
  public let sseClient: DriveSSEClient
  public let connectivityCoordinator: DriveConnectivityCoordinator
  public let launchAtLoginCoordinator: LaunchAtLoginCoordinator
  public let customCAPickerHelper: CustomCAPickerHelper
  public let workspaceOpener: any DriveWorkspaceOpening
  public let filePanelPresenter: any DriveFilePanelPresenting
  public let pasteboard: DrivePasteboardWriting
  public let appBundleURL: URL
  public let appVersion: String

  public private(set) var latestStatusSnapshot: DriveStatusSnapshot?
  public private(set) var latestCacheSnapshot: DriveCacheStatusSnapshot?
  public private(set) var latestCapabilities: DriveCapabilitiesSnapshot?
  public private(set) var latestUpdateStatus: DriveUpdateStatus?
  public private(set) var launchAtLoginStatus: LaunchAtLoginStatus
  public private(set) var launchAtLoginError: String?
  public private(set) var latestDomainRegistrationError: String?
  public private(set) var latestPreservedDirtyBanner: PreservedDirtyRestoreBanner?
  public private(set) var browserSignInState: DriveBrowserSignInState = DriveBrowserSignInState()
  public let securityAccessor: SecurityScopedResourceAccessing

  public var onStatusUpdated: ((DriveStatusSnapshot) -> Void)?
  public var onCacheUpdated: ((DriveCacheStatusSnapshot?) -> Void)?
  public var onOpenUIRequested: ((OpenUITab, String?) -> Void)?
  public var onUpdateStatusChanged: ((DriveUpdateStatus) -> Void)?
  public var onSignInStateChanged: ((DriveBrowserSignInState) -> Void)?
  public var onPreservedDirtyBannerChanged: ((PreservedDirtyRestoreBanner?) -> Void)?

  private let sseConnectedBox = AtomicBoolBox(false)
  private let updateNoticeBox = AtomicBox<DriveUpdateNotice?>(nil)
  private var isStarted = false
  private var statusWatchTask: Task<Void, Never>?
  private var cacheWatchTask: Task<Void, Never>?
  private var handoffWatchTask: Task<Void, Never>?
  private var startupTask: Task<Void, Never>?
  private var openUIWatcher: OpenUIDirectoryWatcher?
  private var updateScheduler: NSBackgroundActivityScheduler?
  private var activeOAuthLogin: PendingDriveOAuthLogin?
  private var browserSignInTask: Task<Void, Never>?
  private var pendingStatusRefreshTask: Task<Void, Never>?
  private let clock: @Sendable () -> Date

  public init(
    config: OutpostDriveMacConfig,
    layout: OutpostDriveAppGroupLayout,
    authStore: OutpostAuthStoreCore,
    domainManagerClient: FileProviderDomainManagerClient = SystemFileProviderDomainManagerClient(),
    materializedClient: FileProviderMaterializedAndEvictionClient = SystemFileProviderMaterializedAndEvictionClient(),
    xpcClient: DriveExtensionXPCClient? = nil,
    sseTransport: DriveSSETransport? = nil,
    networkMonitor: NetworkPathMonitoring = SystemNetworkPathMonitor(),
    pasteboard: DrivePasteboardWriting = SystemDrivePasteboardWriter(),
    notificationPoster: DriveUserNotificationPosting = SystemDriveUserNotificationPoster(),
    launchAtLoginManager: LaunchAtLoginManaging = SystemSMAppServiceLaunchAtLoginManager(),
    workspaceOpener: any DriveWorkspaceOpening = SystemDriveWorkspaceOpener(),
    filePanelPresenter: any DriveFilePanelPresenting = SystemDriveFilePanelPresenter(),
    urlOpener: DriveURLOpening = SystemDriveURLOpener(),
    securityAccessor: SecurityScopedResourceAccessing = SystemSecurityScopedResourceAccessor(),
    httpClientOverride: FileProviderHttpClient? = nil,
    sessionFactoryOverride: OutpostURLSessionFactoring? = nil,
    revokeHttpClientOverride: AuthHttpClient? = nil,
    appBundleURL: URL = Bundle.main.bundleURL,
    appVersion: String? = nil,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) throws {
    self.config = config
    self.layout = layout
    self.authStore = authStore
    self.appBundleURL = appBundleURL
    let resolvedVersion = appVersion
      ?? (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)
      ?? "0.1.0"
    self.appVersion = resolvedVersion

    let customCAStore = OutpostDriveCustomCAStore(layout: layout)
    let preferencesStore = DrivePreferencesStore(layout: layout)
    let controlStateStore = ControlStateStore(layout: layout)
    let statusSnapshotStore = StatusSnapshotStore(layout: layout)
    let availableOfflineMarksStore = AvailableOfflineMarksStore(layout: layout)
    let trashHoldStore = TrashHoldStore(layout: layout)
    let conflictResolutionIntentStore = ConflictResolutionIntentStore(layout: layout)
    let shareLinkHandoffStore = ShareLinkHandoffStore(layout: layout)
    let openUIRequestStore = OpenUIRequestStore(layout: layout)
    let conflictHandoffStore = FileProviderConflictHandoffStore(
      rootDirectoryURL: layout.fileProviderConflictsDirectoryURL
    )
    let fileProviderStateStore = FileProviderStateStore(
      rootDirectoryURL: layout.fileProviderStateDirectoryURL
    )
    let updateCheckStateStore = DriveUpdateCheckStateStore(layout: layout)

    self.customCAStore = customCAStore
    self.preferencesStore = preferencesStore
    self.controlStateStore = controlStateStore
    self.statusSnapshotStore = statusSnapshotStore
    self.availableOfflineMarksStore = availableOfflineMarksStore
    self.trashHoldStore = trashHoldStore
    self.conflictResolutionIntentStore = conflictResolutionIntentStore
    self.shareLinkHandoffStore = shareLinkHandoffStore
    self.openUIRequestStore = openUIRequestStore
    self.conflictHandoffStore = conflictHandoffStore
    self.fileProviderStateStore = fileProviderStateStore
    self.updateCheckStateStore = updateCheckStateStore

    let domainController = DriveDomainLifecycleController(config: config, client: domainManagerClient)
    self.domainController = domainController

    let httpClient = DriveAuthenticatedHTTPClient(
      authStore: authStore,
      customCAStore: customCAStore,
      controlStateStore: controlStateStore,
      domainController: domainController,
      httpClientOverride: httpClientOverride,
      sessionFactoryOverride: sessionFactoryOverride,
      clock: clock
    )
    self.httpClient = httpClient

    self.serverMetaChecker = DriveServerMetaChecker(
      customCAStore: customCAStore,
      controlStateStore: controlStateStore,
      domainController: domainController,
      xpcClient: xpcClient,
      httpClientOverride: httpClientOverride,
      sessionFactoryOverride: sessionFactoryOverride,
      clock: clock
    )

    let diskUsageService = DriveDiskUsageAndProgressService(
      domainController: domainController,
      client: materializedClient,
      availableOfflineMarksStore: availableOfflineMarksStore,
      fileProviderStateStore: fileProviderStateStore,
      clock: clock
    )
    self.diskUsageService = diskUsageService

    self.offlineService = DriveOfflineAndEvictionService(
      domainController: domainController,
      client: materializedClient,
      availableOfflineMarksStore: availableOfflineMarksStore,
      fileProviderStateStore: fileProviderStateStore,
      xpcClient: xpcClient,
      clock: clock
    )

    self.conflictService = DriveConflictResolutionService(
      httpClient: httpClient,
      conflictHandoffStore: conflictHandoffStore,
      conflictResolutionIntentStore: conflictResolutionIntentStore,
      trashHoldStore: trashHoldStore,
      domainController: domainController,
      xpcClient: xpcClient,
      clock: clock
    )

    self.shareLinkService = DriveShareLinkService(
      httpClient: httpClient,
      fileProviderStateStore: fileProviderStateStore,
      domainController: domainController
    )

    self.shareLinkHandoffReceiver = DriveShareLinkHandoffReceiver(
      config: config,
      layout: layout,
      handoffStore: shareLinkHandoffStore,
      preferencesStore: preferencesStore,
      xpcClient: xpcClient,
      pasteboard: pasteboard,
      notificationPoster: notificationPoster,
      clock: clock
    )

    self.oauthService = DriveOAuthService(
      authStore: authStore,
      customCAStore: customCAStore,
      controlStateStore: controlStateStore,
      urlOpener: urlOpener,
      sessionFactoryOverride: sessionFactoryOverride,
      clock: clock
    )

    let dirtyFilter = PreservedDirtyDataFilter(
      layout: layout,
      securityAccessor: securityAccessor,
      clock: clock
    )

    let revocationCoordinator = DriveRevocationCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController,
      controlStateStore: controlStateStore,
      statusSnapshotStore: statusSnapshotStore,
      availableOfflineMarksStore: availableOfflineMarksStore,
      trashHoldStore: trashHoldStore,
      conflictResolutionIntentStore: conflictResolutionIntentStore,
      shareLinkHandoffStore: shareLinkHandoffStore,
      openUIRequestStore: openUIRequestStore,
      conflictHandoffStore: conflictHandoffStore,
      fileProviderStateStore: fileProviderStateStore,
      dirtyFilter: dirtyFilter,
      clock: clock
    )
    self.revocationCoordinator = revocationCoordinator

    self.signOutCoordinator = DriveSignOutCoordinator(
      layout: layout,
      authStore: authStore,
      customCAStore: customCAStore,
      domainController: domainController,
      controlStateStore: controlStateStore,
      statusSnapshotStore: statusSnapshotStore,
      availableOfflineMarksStore: availableOfflineMarksStore,
      trashHoldStore: trashHoldStore,
      conflictResolutionIntentStore: conflictResolutionIntentStore,
      shareLinkHandoffStore: shareLinkHandoffStore,
      openUIRequestStore: openUIRequestStore,
      conflictHandoffStore: conflictHandoffStore,
      fileProviderStateStore: fileProviderStateStore,
      dirtyFilter: dirtyFilter,
      revokeHttpClientOverride: revokeHttpClientOverride,
      clock: clock
    )

    self.updateChecker = try DriveUpdateChecker(
      currentVersionString: resolvedVersion,
      preferencesStore: preferencesStore,
      stateStore: updateCheckStateStore,
      sessionFactory: sessionFactoryOverride ?? OutpostURLSessionFactory(),
      clock: clock
    )

    let sseBox = self.sseConnectedBox
    let noticeBox = self.updateNoticeBox
    let runtimeHookBox = WeakRuntimeHookBox()

    let effectiveSSETransport = sseTransport ?? URLSessionDriveSSETransport(customCAStore: customCAStore)
    let sseClient = DriveSSEClient(
      authStore: authStore,
      controlStateStore: controlStateStore,
      domainController: domainController,
      transport: effectiveSSETransport,
      configuration: DriveSSEClientConfiguration(
        deviceName: Host.current().localizedName,
        appVersion: resolvedVersion
      ),
      clock: clock,
      onAuthRevoked: { reason in
        _ = await revocationCoordinator.handleOnlineAuthRevoked(
          reason: reason,
          deviceName: Host.current().localizedName,
          appVersion: resolvedVersion
        )
        runtimeHookBox.triggerStatusRefresh()
      },
      onConfirmedRevocation: { action in
        let marker = authStore.getPendingRevocationMarker()
        let resolvedReason = marker?.message
          ?? marker?.errorCode
          ?? (action == .wipe ? "device_revoked" : "session_revoked")
        _ = await revocationCoordinator.executeConfirmedTeardown(
          action: action,
          reason: resolvedReason
        )
        runtimeHookBox.triggerStatusRefresh()
      },
      onConnectionStateChanged: { connected in
        sseBox.set(connected)
        runtimeHookBox.triggerStatusRefresh()
      }
    )
    self.sseClient = sseClient

    self.connectivityCoordinator = DriveConnectivityCoordinator(
      monitor: networkMonitor,
      authStore: authStore,
      controlStateStore: controlStateStore,
      domainController: domainController,
      onConnectivityRestored: {
        _ = await revocationCoordinator.executePendingRevocationIfNeeded()
        await sseClient.wakeForImmediateReconnect()
      },
      onReachabilityChanged: { _ in
        runtimeHookBox.triggerStatusRefresh()
      }
    )

    self.controlPlane = DriveControlPlane(
      config: config,
      layout: layout,
      authStore: authStore,
      customCAStore: customCAStore,
      domainController: domainController,
      controlStateStore: controlStateStore,
      statusSnapshotStore: statusSnapshotStore,
      openUIRequestStore: openUIRequestStore,
      availableOfflineMarksStore: availableOfflineMarksStore,
      trashHoldStore: trashHoldStore,
      conflictHandoffStore: conflictHandoffStore,
      fileProviderStateStore: fileProviderStateStore,
      xpcClient: xpcClient,
      urlOpener: urlOpener,
      appVersion: resolvedVersion,
      sseConnectedProvider: { sseBox.get() },
      reachabilityProvider: { networkMonitor.currentReachability },
      cacheStatusProvider: { account in
        try? await diskUsageService.snapshot(forAccount: account)
      },
      updateNoticeProvider: { noticeBox.get() },
      clock: clock
    )

    let launchCoordinator = LaunchAtLoginCoordinator(
      service: launchAtLoginManager,
      preferencesStore: preferencesStore
    )
    self.launchAtLoginCoordinator = launchCoordinator
    self.launchAtLoginStatus = launchCoordinator.currentStatus

    self.customCAPickerHelper = CustomCAPickerHelper(
      customCAStore: customCAStore,
      preferencesStore: preferencesStore,
      securityAccessor: securityAccessor
    )
    self.securityAccessor = securityAccessor
    self.workspaceOpener = workspaceOpener
    self.filePanelPresenter = filePanelPresenter
    self.pasteboard = pasteboard
    self.clock = clock

    runtimeHookBox.attach { [weak self] in
      Task { @MainActor [weak self] in
        self?.scheduleStatusRefresh()
      }
    }
  }

  /// Production builder wired inside `OutpostDriveAppDelegate`.
  /// Fails closed if the Team-ID App Group container is unavailable instead of
  /// silently falling back to an unshared directory.
  public static func makeProduction(
    bundle: Bundle = .main,
    onModalPanelStateChanged: ((Bool) -> Void)? = nil
  ) throws -> OutpostDriveAppRuntime {
    let config = OutpostDriveMacConfig.resolve(bundle: bundle)
    guard let layout = OutpostDriveAppGroupLayout.resolve(appGroupID: config.appGroupID) else {
      throw OutpostDriveAppStartupError.appGroupUnavailable(appGroupID: config.appGroupID)
    }

    let customCAStore = OutpostDriveCustomCAStore(layout: layout)
    let dynamicSessionFactory = DynamicCustomCASessionFactory(customCAStore: customCAStore)
    let authStore = OutpostAuthStoreCore.fromBundle(
      bundle,
      profile: .drive,
      sessionFactory: dynamicSessionFactory
    )
    let xpcClient = SystemDriveExtensionXPCClient(config: config)
    let filePanelPresenter = SystemDriveFilePanelPresenter(
      onModalPanelStateChanged: onModalPanelStateChanged
    )

    return try OutpostDriveAppRuntime(
      config: config,
      layout: layout,
      authStore: authStore,
      xpcClient: xpcClient,
      filePanelPresenter: filePanelPresenter,
      appBundleURL: bundle.bundleURL
    )
  }

  // MARK: - Background Lifecycle

  public func start() {
    guard !isStarted else { return }
    isStarted = true

    // 1. Default-on Launch at Login (`SMAppService.mainApp`), respecting user opt-out.
    let launchReconcile = launchAtLoginCoordinator.reconcileOnLaunch()
    launchAtLoginStatus = launchReconcile.status
    launchAtLoginError = launchReconcile.errorMessage

    // 2. Connectivity monitor (`NWPathMonitor`).
    connectivityCoordinator.start()

    // 3. Watch Copy Share Link clipboard hand-offs at launch + live signals.
    handoffWatchTask = Task { [weak self] in
      guard let self else { return }
      for await _ in self.shareLinkHandoffReceiver.watchAndDeliverHandoffs() {
        if Task.isCancelled { break }
      }
    }

    // 4. Watch combined status snapshots (keeps NSStatusItem icon live while popover is closed).
    statusWatchTask = Task { [weak self] in
      guard let self else { return }
      for await snapshot in self.controlPlane.watchStatus() {
        if Task.isCancelled { break }
        await MainActor.run {
          self.latestStatusSnapshot = snapshot
          self.onStatusUpdated?(snapshot)
        }
      }
    }

    // 5. Watch materialized/pending/progress changes (`globalProgress` + OS notifications).
    cacheWatchTask = Task { [weak self] in
      guard let self else { return }
      for await cacheSnapshot in self.diskUsageService.watchChanges() {
        if Task.isCancelled { break }
        await MainActor.run {
          self.latestCacheSnapshot = cacheSnapshot
          self.onCacheUpdated?(cacheSnapshot)
          self.scheduleStatusRefresh()
        }
      }
    }

    // 6. Watch CLI `open-ui` requests in App Group (zero polling).
    openUIWatcher = OpenUIDirectoryWatcher(directoryURL: layout.rootDirectoryURL) { [weak self] in
      Task { @MainActor [weak self] in
        self?.drainPendingOpenUIRequest()
      }
    }
    openUIWatcher?.start()
    drainPendingOpenUIRequest()

    // 7. Schedule daily repeating passive GitHub Releases update check for long-running sessions.
    let scheduler = NSBackgroundActivityScheduler(identifier: "\(config.appBundleID).update-check")
    scheduler.repeats = true
    scheduler.interval = TimeInterval(DriveUpdateChecker.defaultCheckIntervalSeconds)
    scheduler.tolerance = 3_600
    scheduler.schedule { [weak self] completion in
      Task { @MainActor [weak self] in
        await self?.refreshCapabilitiesAndPassiveUpdateCheck()
        completion(.finished)
      }
    }
    updateScheduler = scheduler

    // 8. Pending revocation check -> repair missing Finder domain -> immediate `.workingSet` refresh + live SSE -> passive update check.
    startupTask = Task { [weak self] in
      guard let self else { return }
      _ = await self.revocationCoordinator.executePendingRevocationIfNeeded()
      guard !Task.isCancelled else { return }
      await self.ensureDomainRegisteredIfSignedIn()
      guard !Task.isCancelled else { return }
      await self.sseClient.start()
      await self.refreshCapabilitiesAndPassiveUpdateCheck()
      await self.refreshStatusNow()
    }
  }

  public func stop() {
    guard isStarted else { return }
    isStarted = false
    startupTask?.cancel()
    startupTask = nil
    pendingStatusRefreshTask?.cancel()
    pendingStatusRefreshTask = nil
    statusWatchTask?.cancel()
    statusWatchTask = nil
    cacheWatchTask?.cancel()
    cacheWatchTask = nil
    handoffWatchTask?.cancel()
    handoffWatchTask = nil
    cancelBrowserSignIn()
    openUIWatcher?.stop()
    openUIWatcher = nil
    updateScheduler?.invalidate()
    updateScheduler = nil
    connectivityCoordinator.stop()
    sseConnectedBox.set(false)
    if let existing = statusSnapshotStore.load(), existing.sseConnected {
      let updated = DriveStatusSnapshot(
        capturedAt: OutpostISO8601.format(clock()),
        account: existing.account,
        connectionState: existing.connectionState,
        mountpoint: existing.mountpoint,
        sseConnected: false,
        sseOwnerPid: nil,
        isPaused: existing.isPaused,
        pendingChangesCount: existing.pendingChangesCount,
        conflictsCount: existing.conflictsCount,
        trashHoldsCount: existing.trashHoldsCount,
        materializedBytes: existing.materializedBytes,
        availableOfflineBytes: existing.availableOfflineBytes,
        availableOfflineCount: existing.availableOfflineCount,
        transfers: existing.transfers,
        compatibility: existing.compatibility,
        updateNotice: existing.updateNotice,
        lastSyncAt: existing.lastSyncAt,
        lastError: existing.lastError
      )
      try? statusSnapshotStore.write(updated)
    }
    Task { [sseClient] in
      await sseClient.stop()
    }
  }

  /// Repairs a missing `NSFileProviderDomain` on launch when signed in, unlocked,
  /// compatible, and not mid-sign-out hold (H3).
  public func ensureDomainRegisteredIfSignedIn() async {
    guard case .ok = authStore.readCredentials() else { return }
    guard !controlStateStore.isLocked() else { return }
    if controlStateStore.load()?.compatibilityState?.status == .appTooOld { return }
    if (try? signOutCoordinator.pendingDirtyHold()) != nil { return }

    do {
      let existing = try await domainController.inspectDomainStatus()
      let testingModes = DriveFileProviderDomainFactory.defaultTestingModesForCurrentProcess()
      if existing == nil || (existing?.userEnabled == false && !testingModes.isEmpty) {
        _ = try await domainController.registerDomain(testingModes: testingModes)
      }
      latestDomainRegistrationError = nil
      _ = await attemptRestorePreservedDirtyFiles()
    } catch {
      latestDomainRegistrationError = "Could not register Finder drive: \(error.localizedDescription)"
    }
  }

  /// Attempts to restore any preserved unsent dirty files (left by a prior `lock` or
  /// cancelled sign-out) back into the live Finder mountpoint once unlocked and mounted.
  @discardableResult
  public func attemptRestorePreservedDirtyFiles() async -> PreservedDirtyRestoreBanner? {
    guard let lock = controlStateStore.load()?.lockState, !lock.isLocked else {
      return nil
    }
    let hasPointer = (lock.preservedDirtyPath?.isEmpty == false)
      || (lock.preservedDirtyBookmarkBase64?.isEmpty == false)
    guard hasPointer else {
      if latestPreservedDirtyBanner?.isPending == true {
        updatePreservedDirtyBanner(nil)
      }
      return latestPreservedDirtyBanner
    }

    let preservedPath = lock.preservedDirtyPath
    let mountURL = try? await domainController.mountpointURL()
    let scopedMount = mountURL.map { securityAccessor.startAccessing($0) } ?? false
    defer {
      if scopedMount, let mountURL {
        securityAccessor.stopAccessing(mountURL)
      }
    }
    var isDir: ObjCBool = false
    guard let mountURL,
          FileManager.default.fileExists(atPath: mountURL.path, isDirectory: &isDir),
          isDir.boolValue else {
      let pathNote = preservedPath.map { " at \(OutpostDriveFormatting.shortDisplayPath($0))" } ?? ""
      let banner = PreservedDirtyRestoreBanner(
        isPending: true,
        preservedPath: preservedPath,
        message: "Unsaved local files are preserved\(pathNote) and will restore once Outpost Drive finishes mounting."
      )
      updatePreservedDirtyBanner(banner)
      return banner
    }

    do {
      let result = try await revocationCoordinator.restorePreservedDirtyFiles(intoMountpoint: mountURL)
      if result.didRestoreFiles {
        let noun = result.restoredCount == 1 ? "file" : "files"
        let banner = PreservedDirtyRestoreBanner(
          isPending: false,
          restoredCount: result.restoredCount,
          restoredRelativePaths: result.restoredRelativePaths,
          preservedPath: nil,
          message: "Restored \(result.restoredCount) unsaved \(noun) back into Outpost Drive."
        )
        updatePreservedDirtyBanner(banner)
        return banner
      } else {
        updatePreservedDirtyBanner(nil)
        return nil
      }
    } catch {
      let banner = PreservedDirtyRestoreBanner(
        isPending: true,
        preservedPath: preservedPath,
        message: "Could not restore unsaved local files yet: \(error.localizedDescription)"
      )
      updatePreservedDirtyBanner(banner)
      return banner
    }
  }

  public func dismissPreservedDirtyBanner() {
    updatePreservedDirtyBanner(nil)
  }

  private func updatePreservedDirtyBanner(_ banner: PreservedDirtyRestoreBanner?) {
    latestPreservedDirtyBanner = banner
    onPreservedDirtyBannerChanged?(banner)
  }

  /// Coalesced live status recomputation triggered by reachability, SSE, and transfer changes (H4).
  public func scheduleStatusRefresh() {
    guard pendingStatusRefreshTask == nil else { return }
    pendingStatusRefreshTask = Task { @MainActor [weak self] in
      guard let self else { return }
      defer { self.pendingStatusRefreshTask = nil }
      await self.refreshStatusNow()
    }
  }

  @discardableResult
  public func refreshStatusNow() async -> DriveStatusSnapshot {
    let snapshot = await controlPlane.status()
    latestStatusSnapshot = snapshot
    onStatusUpdated?(snapshot)
    return snapshot
  }

  // MARK: - Runtime-Owned Browser Sign-In (Survives Popover Close — H2)

  public func startBrowserSignIn(instanceUrl: String, timeoutSeconds: TimeInterval = 300) {
    let trimmed = instanceUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      updateSignInState(DriveBrowserSignInState(isSigningIn: false, errorMessage: "Enter your Outpost Instance URL (https://…)."))
      return
    }
    guard !browserSignInState.isSigningIn else { return }
    updateSignInState(DriveBrowserSignInState(isSigningIn: true, errorMessage: nil))

    browserSignInTask?.cancel()
    browserSignInTask = Task { [weak self] in
      guard let self else { return }
      do {
        let options = DriveOAuthLoginOptions(
          instanceUrl: trimmed,
          deviceName: Host.current().localizedName,
          appVersion: self.appVersion
        )
        let pending = try await self.oauthService.startLogin(options: options)
        self.activeOAuthLogin = pending
        let result = try await self.oauthService.completeLoginWaitingForCallback(
          pending,
          timeoutSeconds: timeoutSeconds,
          onBeforeSaveAccount: { [revocationCoordinator = self.revocationCoordinator] account in
            _ = try await revocationCoordinator.reconcileAccountOnSignIn(account)
          }
        )
        do {
          _ = try await self.domainController.registerDomain()
          self.latestDomainRegistrationError = nil
        } catch {
          self.latestDomainRegistrationError = "Signed in, but could not register Finder drive: \(error.localizedDescription)"
        }
        _ = await self.attemptRestorePreservedDirtyFiles()
        await self.restartLiveServicesAfterSignIn()
        self.activeOAuthLogin = nil
        self.updateSignInState(
          DriveBrowserSignInState(
            isSigningIn: false,
            errorMessage: self.latestDomainRegistrationError,
            completedInstanceURL: result.account.instanceUrl
          )
        )
      } catch is CancellationError {
        self.activeOAuthLogin = nil
        self.updateSignInState(DriveBrowserSignInState(isSigningIn: false, errorMessage: nil))
      } catch {
        self.activeOAuthLogin = nil
        self.updateSignInState(DriveBrowserSignInState(isSigningIn: false, errorMessage: error.localizedDescription))
      }
    }
  }

  public func cancelBrowserSignIn() {
    browserSignInTask?.cancel()
    browserSignInTask = nil
    activeOAuthLogin?.cancel()
    activeOAuthLogin = nil
    if browserSignInState.isSigningIn || browserSignInState.errorMessage != nil {
      updateSignInState(DriveBrowserSignInState(isSigningIn: false, errorMessage: nil))
    }
  }

  public func clearCompletedSignInState() {
    if browserSignInState.completedInstanceURL != nil || browserSignInState.errorMessage != nil {
      updateSignInState(DriveBrowserSignInState(isSigningIn: browserSignInState.isSigningIn, errorMessage: nil, completedInstanceURL: nil))
    }
  }

  private func updateSignInState(_ state: DriveBrowserSignInState) {
    browserSignInState = state
    onSignInStateChanged?(state)
  }

  public var currentNow: Date {
    clock()
  }

  /// Handles `outpost-drive://copy-share-link` and `outpost-drive://open-ui` wake URLs
  /// delivered via `NSApplicationDelegate.application(_:open:)`.
  @discardableResult
  public func handleIncomingURL(_ url: URL) async -> Bool {
    guard let parsed = OutpostDriveCustomURL.parse(url, expectedScheme: config.urlScheme) else {
      return false
    }
    switch parsed {
    case .copyShareLink:
      _ = await shareLinkHandoffReceiver.handleIncomingURL(url)
      return true

    case .openUI(let tab, let requestId, let itemId):
      // Consume any queued file request so the directory watcher doesn't fire a duplicate open,
      // and pick one request atomically (never mixing tab from one with itemId from another — L7).
      let consumed = try? controlPlane.consumePendingOpenUIRequest()
      if let consumed, let requestId, consumed.requestId == requestId {
        onOpenUIRequested?(consumed.tab, consumed.itemId)
      } else {
        onOpenUIRequested?(tab, itemId)
      }
      return true
    }
  }

  public func drainPendingOpenUIRequest() {
    guard let request = try? controlPlane.consumePendingOpenUIRequest() else { return }
    onOpenUIRequested?(request.tab, request.itemId)
  }

  /// Refreshes `/api/v1/me/capabilities` via `DriveAuthenticatedHTTPClient` (which handles
  /// automatic 401 refresh + custom CA + `X-Outpost-Drive-Protocol`) and runs the opt-out
  /// passive daily GitHub Releases update check when permitted by BOTH local Preferences
  /// and Instance `external_lookups` (M4).
  public func refreshCapabilitiesAndPassiveUpdateCheck() async {
    let signedIn: Bool
    if case .ok = authStore.readCredentials() {
      signedIn = true
    } else {
      signedIn = false
    }

    if signedIn {
      if let instanceUrl = httpClient.currentInstanceURL() {
        _ = await serverMetaChecker.checkCompatibility(instanceUrl: instanceUrl)
      }
      if let caps = await fetchCapabilitiesWithRefresh() {
        latestCapabilities = caps
      }
    } else {
      latestCapabilities = nil
    }

    let updateStatus = await updateChecker.checkIfDue(
      signedIn: signedIn,
      capabilities: latestCapabilities
    )
    latestUpdateStatus = updateStatus
    updateNoticeBox.set(updateStatus.asDriveUpdateNotice())
    onUpdateStatusChanged?(updateStatus)
  }

  private func fetchCapabilitiesWithRefresh() async -> DriveCapabilitiesSnapshot? {
    guard let (resp, _) = try? await httpClient.send(
      method: "GET",
      apiPath: "/api/v1/me/capabilities"
    ), (200...299).contains(resp.statusCode),
    let json = (try? JSONSerialization.jsonObject(with: resp.body)) as? [String: Any],
    let rawUserId = (json["user_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
    !rawUserId.isEmpty else {
      return nil
    }
    let capabilities = (json["capabilities"] as? [String]) ?? []
    let features = (json["features"] as? [String: Any]) ?? [:]
    let driveObj = (json["drive"] as? [String: Any]) ?? [:]
    return DriveCapabilitiesSnapshot(
      userId: rawUserId,
      capabilities: capabilities,
      externalLookupsEnabled: (features["external_lookups"] as? Bool) ?? true,
      shareLinksEnabled: (features["share_links"] as? Bool) ?? true,
      driveReadOnly: (driveObj["read_only"] as? Bool) ?? false,
      driveCanDelete: (driveObj["can_delete"] as? Bool) ?? true,
      serverVersion: json["server_version"] as? String
    )
  }

  public func setLaunchAtLoginEnabled(_ enabled: Bool) throws -> LaunchAtLoginStatus {
    let updated = try launchAtLoginCoordinator.setEnabled(enabled)
    launchAtLoginStatus = updated
    launchAtLoginError = nil
    return updated
  }

  public func restartLiveServicesAfterSignIn() async {
    await sseClient.stop()
    await sseClient.start()
    await refreshCapabilitiesAndPassiveUpdateCheck()
    await refreshStatusNow()
  }

  public func stopLiveServicesAfterSignOut() async {
    await sseClient.stop()
    latestCapabilities = nil
    latestCacheSnapshot = nil
    latestDomainRegistrationError = nil
    updatePreservedDirtyBanner(nil)
    onCacheUpdated?(nil)
    updateNoticeBox.set(nil)
    latestUpdateStatus = updateChecker.currentStatus(signedIn: false, capabilities: nil)
    if let st = latestUpdateStatus {
      onUpdateStatusChanged?(st)
    }
    await refreshStatusNow()
  }
}

// MARK: - Internal Concurrency & Watcher Helpers

private final class WeakRuntimeHookBox: @unchecked Sendable {
  private let lock = NSLock()
  private var onRefresh: (@Sendable () -> Void)?

  func attach(_ handler: @escaping @Sendable () -> Void) {
    lock.withLock { onRefresh = handler }
  }

  func triggerStatusRefresh() {
    let handler = lock.withLock { onRefresh }
    handler?()
  }
}

private final class AtomicBoolBox: @unchecked Sendable {
  private let lock = NSLock()
  private var value: Bool
  init(_ initial: Bool) { self.value = initial }
  func get() -> Bool { lock.withLock { value } }
  func set(_ next: Bool) { lock.withLock { value = next } }
}

private final class AtomicBox<T: Sendable>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: T
  init(_ initial: T) { self.value = initial }
  func get() -> T { lock.withLock { value } }
  func set(_ next: T) { lock.withLock { value = next } }
}

private final class OpenUIDirectoryWatcher: @unchecked Sendable {
  private let directoryURL: URL
  private let onChange: @Sendable () -> Void
  private let queue = DispatchQueue(label: "com.tumbleweedlabs.outpost.drive.open-ui-watch")
  private let lock = NSLock()
  private var source: DispatchSourceFileSystemObject?
  private var stopped = false

  init(directoryURL: URL, onChange: @escaping @Sendable () -> Void) {
    self.directoryURL = directoryURL
    self.onChange = onChange
  }

  func start() {
    lock.withLock { stopped = false }
    armSource()
  }

  private func armSource() {
    guard !lock.withLock({ stopped }) else { return }
    try? FileManager.default.createDirectory(at: directoryURL, withIntermediateDirectories: true)
    let fd = directoryURL.withUnsafeFileSystemRepresentation { ptr -> Int32 in
      guard let ptr else { return -1 }
      return Darwin.open(ptr, O_EVTONLY)
    }
    guard fd >= 0 else { return }
    let src = DispatchSource.makeFileSystemObjectSource(
      fileDescriptor: fd,
      eventMask: [.write, .rename, .extend, .attrib, .delete],
      queue: queue
    )
    let callback = onChange
    src.setEventHandler { [weak self] in
      callback()
      let mask = src.data
      if mask.contains(.delete) || mask.contains(.rename) {
        self?.armSource()
      }
    }
    src.setCancelHandler {
      _ = Darwin.close(fd)
    }
    let old = lock.withLock { () -> DispatchSourceFileSystemObject? in
      if stopped { return src }
      let prev = source
      source = src
      return prev
    }
    old?.cancel()
    if !lock.withLock({ stopped }) {
      src.resume()
    }
  }

  func stop() {
    let existing = lock.withLock { () -> DispatchSourceFileSystemObject? in
      stopped = true
      let prev = source
      source = nil
      return prev
    }
    existing?.cancel()
  }
}
