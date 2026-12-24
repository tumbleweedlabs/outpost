import Darwin
import Foundation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore

// MARK: - Injectable I/O, Opener & Clipboard Seams

public protocol CLIStandardIO: Sendable {
  var isStdinTTY: Bool { get }
  func writeStdout(_ text: String)
  func writeStderr(_ text: String)
  func readLine() -> String?
  func readSecret(prompt: String, forceStdin: Bool) throws -> String
}

public final class SystemCLIStandardIO: CLIStandardIO, @unchecked Sendable {
  public init() {}

  public var isStdinTTY: Bool {
    isatty(STDIN_FILENO) == 1
  }

  public func writeStdout(_ text: String) {
    fputs(text, stdout)
    fflush(stdout)
  }

  public func writeStderr(_ text: String) {
    fputs(text, stderr)
    fflush(stderr)
  }

  public func readLine() -> String? {
    Swift.readLine(strippingNewline: true)
  }

  public func readSecret(prompt: String, forceStdin: Bool) throws -> String {
    if forceStdin || !isStdinTTY {
      guard let line = Swift.readLine(strippingNewline: false) else {
        throw OutpostDriveCLIError.invalidArgument("secret input must not be empty")
      }
      let trimmed = line.trimmingCharacters(in: CharacterSet(charactersIn: "\r\n"))
      guard !trimmed.isEmpty else {
        throw OutpostDriveCLIError.invalidArgument("secret input must not be empty")
      }
      return trimmed
    }

    writeStderr(prompt)
    var originalTermios = termios()
    let hasTermios = tcgetattr(STDIN_FILENO, &originalTermios) == 0
    if hasTermios {
      gSavedTermiosForSignal = originalTermios
      gHasSavedTermiosForSignal = 1
      var noEcho = originalTermios
      noEcho.c_lflag &= ~tcflag_t(ECHO)
      _ = tcsetattr(STDIN_FILENO, TCSANOW, &noEcho)
    }
    let prevSigInt = signal(SIGINT, restoreTermiosOnSignal)
    let prevSigTerm = signal(SIGTERM, restoreTermiosOnSignal)
    defer {
      _ = signal(SIGINT, prevSigInt)
      _ = signal(SIGTERM, prevSigTerm)
      if hasTermios {
        _ = tcsetattr(STDIN_FILENO, TCSANOW, &originalTermios)
        gHasSavedTermiosForSignal = 0
      }
      writeStderr("\n")
    }

    guard let line = Swift.readLine(strippingNewline: false) else {
      throw OutpostDriveCLIError.invalidArgument("secret input must not be empty")
    }
    let trimmed = line.trimmingCharacters(in: CharacterSet(charactersIn: "\r\n"))
    guard !trimmed.isEmpty else {
      throw OutpostDriveCLIError.invalidArgument("secret input must not be empty")
    }
    return trimmed
  }
}

public protocol CLIFileOpening: Sendable {
  func openLocalFile(at url: URL) throws
}

public struct SystemCLIFileOpener: CLIFileOpening {
  public init() {}

  public func openLocalFile(at url: URL) throws {
    guard FileManager.default.fileExists(atPath: url.path) else {
      throw OutpostDriveCLIError.notFound("file does not exist on disk: \(url.path)")
    }
    let envOpener = ProcessInfo.processInfo.environment["OUTPOST_DRIVE_OPENER"]?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let executablePath = (envOpener?.isEmpty == false) ? envOpener! : "/usr/bin/open"

    let process = Process()
    process.executableURL = URL(fileURLWithPath: executablePath)
    process.arguments = [url.path]
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    do {
      try process.run()
      process.waitUntilExit()
    } catch {
      throw OutpostDriveCLIError.ioError("failed to invoke \(executablePath): \(error.localizedDescription)")
    }
    guard process.terminationStatus == 0 else {
      throw OutpostDriveCLIError.generalError(
        code: "open_failed",
        message: "\(executablePath) failed to open \(url.path) (exit status \(process.terminationStatus))"
      )
    }
  }
}

/// CLI clipboard writer honoring `OUTPOST_DRIVE_CLIPBOARD_CMD` for deterministic tests
/// and using `pbcopy` (with `SystemDrivePasteboardWriter` fallback) on macOS.
public struct SystemCLIPasteboardWriter: DrivePasteboardWriting {
  public init() {}

  @discardableResult
  public func copyString(_ value: String) -> Bool {
    if let overrideCmd = ProcessInfo.processInfo.environment["OUTPOST_DRIVE_CLIPBOARD_CMD"]?
      .trimmingCharacters(in: .whitespacesAndNewlines),
       !overrideCmd.isEmpty {
      return pipeToCommand(executablePath: overrideCmd, arguments: [], text: value)
    }
    if pipeToCommand(executablePath: "/usr/bin/pbcopy", arguments: [], text: value) {
      return true
    }
    return SystemDrivePasteboardWriter().copyString(value)
  }

  private func pipeToCommand(executablePath: String, arguments: [String], text: String) -> Bool {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executablePath)
    process.arguments = arguments
    let stdinPipe = Pipe()
    process.standardInput = stdinPipe
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    do {
      try process.run()
      try stdinPipe.fileHandleForWriting.write(contentsOf: Data(text.utf8))
      try stdinPipe.fileHandleForWriting.close()
      process.waitUntilExit()
      return process.terminationStatus == 0
    } catch {
      try? stdinPipe.fileHandleForWriting.close()
      return false
    }
  }
}

// MARK: - Complete Service Wiring Over OutpostDriveMacCore

/// Thin service container wiring `OutpostDriveCLICore` over `OutpostDriveMacCore` without
/// duplicating any business logic.
public final class OutpostDriveCLIServices: @unchecked Sendable {
  public let config: OutpostDriveMacConfig
  public let layout: OutpostDriveAppGroupLayout
  public let authStore: OutpostAuthStoreCore
  public let customCAStore: OutpostDriveCustomCAStore
  public let preferencesStore: DrivePreferencesStore
  public let updateCheckStateStore: DriveUpdateCheckStateStore
  public let availableOfflineMarksStore: AvailableOfflineMarksStore
  public let trashHoldStore: TrashHoldStore
  public let conflictResolutionIntentStore: ConflictResolutionIntentStore
  public let conflictHandoffStore: FileProviderConflictHandoffStore
  public let fileProviderStateStore: FileProviderStateStore
  public let controlStateStore: ControlStateStore
  public let domainController: DriveDomainLifecycleController
  public let controlPlane: DriveControlPlane
  public let diskUsageService: DriveDiskUsageAndProgressService
  public let offlineService: DriveOfflineAndEvictionService
  public let authenticatedHTTPClient: DriveAuthenticatedHTTPClient
  public let conflictService: DriveConflictResolutionService
  public let shareService: DriveShareLinkService
  public let oauthService: DriveOAuthService
  public let revocationCoordinator: DriveRevocationCoordinator
  public let signOutCoordinator: DriveSignOutCoordinator
  public let updateChecker: DriveUpdateChecker?
  public let pasteboard: DrivePasteboardWriting
  public let fileOpener: CLIFileOpening
  public let io: CLIStandardIO
  public let currentDirectoryProvider: @Sendable () -> String
  public let homeDirectoryURL: URL
  public let appVersion: String
  public let clock: @Sendable () -> Date

  public init(
    config: OutpostDriveMacConfig,
    layout: OutpostDriveAppGroupLayout,
    authStore: OutpostAuthStoreCore,
    customCAStore: OutpostDriveCustomCAStore,
    preferencesStore: DrivePreferencesStore,
    updateCheckStateStore: DriveUpdateCheckStateStore,
    availableOfflineMarksStore: AvailableOfflineMarksStore,
    trashHoldStore: TrashHoldStore,
    conflictResolutionIntentStore: ConflictResolutionIntentStore,
    conflictHandoffStore: FileProviderConflictHandoffStore,
    fileProviderStateStore: FileProviderStateStore,
    controlStateStore: ControlStateStore,
    domainController: DriveDomainLifecycleController,
    controlPlane: DriveControlPlane,
    diskUsageService: DriveDiskUsageAndProgressService,
    offlineService: DriveOfflineAndEvictionService,
    authenticatedHTTPClient: DriveAuthenticatedHTTPClient,
    conflictService: DriveConflictResolutionService,
    shareService: DriveShareLinkService,
    oauthService: DriveOAuthService,
    revocationCoordinator: DriveRevocationCoordinator,
    signOutCoordinator: DriveSignOutCoordinator,
    updateChecker: DriveUpdateChecker?,
    pasteboard: DrivePasteboardWriting,
    fileOpener: CLIFileOpening,
    io: CLIStandardIO,
    currentDirectoryProvider: @escaping @Sendable () -> String,
    homeDirectoryURL: URL,
    appVersion: String,
    clock: @escaping @Sendable () -> Date
  ) {
    self.config = config
    self.layout = layout
    self.authStore = authStore
    self.customCAStore = customCAStore
    self.preferencesStore = preferencesStore
    self.updateCheckStateStore = updateCheckStateStore
    self.availableOfflineMarksStore = availableOfflineMarksStore
    self.trashHoldStore = trashHoldStore
    self.conflictResolutionIntentStore = conflictResolutionIntentStore
    self.conflictHandoffStore = conflictHandoffStore
    self.fileProviderStateStore = fileProviderStateStore
    self.controlStateStore = controlStateStore
    self.domainController = domainController
    self.controlPlane = controlPlane
    self.diskUsageService = diskUsageService
    self.offlineService = offlineService
    self.authenticatedHTTPClient = authenticatedHTTPClient
    self.conflictService = conflictService
    self.shareService = shareService
    self.oauthService = oauthService
    self.revocationCoordinator = revocationCoordinator
    self.signOutCoordinator = signOutCoordinator
    self.updateChecker = updateChecker
    self.pasteboard = pasteboard
    self.fileOpener = fileOpener
    self.io = io
    self.currentDirectoryProvider = currentDirectoryProvider
    self.homeDirectoryURL = homeDirectoryURL
    self.appVersion = appVersion
    self.clock = clock
  }

  /// Resolves the live macOS production service graph from `Bundle.main` and the shared
  /// App Group container, wiring bare `Contents/MacOS/outpost-drive` to delegate Keychain
  /// operations to `Contents/Helpers/outpost-drive.app` on `-34018`.
  public static func makeProduction(
    bundle: Bundle = .main,
    currentExecutablePath: String? = nil,
    io: CLIStandardIO = SystemCLIStandardIO()
  ) throws -> OutpostDriveCLIServices {
    let config = OutpostDriveMacConfig.resolve(bundle: bundle)
    guard let layout = OutpostDriveAppGroupLayout.resolve(appGroupID: config.appGroupID) else {
      throw OutpostDriveCLIError.serviceUnavailable(
        "App Group container '\(config.appGroupID)' is unavailable. Verify Outpost Drive.app is installed and signed."
      )
    }

    let appVersion = (bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
      .flatMap { $0.isEmpty ? nil : $0 } ?? "0.1.0"

    let customCAStore = OutpostDriveCustomCAStore(layout: layout)
    let sessionFactory = DynamicCustomCASessionFactory(customCAStore: customCAStore)

    let helperURL = currentExecutablePath.flatMap {
      OutpostDriveCLIBundlePaths.resolveKeychainHelperExecutableURL(currentExecutablePath: $0)
    }
    let helperTransport = helperURL.map { SubprocessCLIKeychainHelperTransport(helperExecutableURL: $0) }
    let hybridCreds = CLIHybridCredentialStorage(
      accessGroup: config.keychainAccessGroup,
      primary: KeychainCredentialStorage(accessGroup: config.keychainAccessGroup, profile: .drive),
      helperTransport: helperTransport
    )

    let appSupportBase = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? FileManager.default.temporaryDirectory
    let privateInstallDir = appSupportBase.appendingPathComponent("outpost-auth-store", isDirectory: true)
    let sharedMetadataDir = layout.containerURL.appendingPathComponent(
      FileSharedMetadataStorage.directoryName,
      isDirectory: true
    )
    let shareHandoffDir = layout.containerURL.appendingPathComponent(
      FileSharedMetadataStorage.shareHandoffDirectoryName,
      isDirectory: true
    )

    let authStore = OutpostAuthStoreCore(
      profile: .drive,
      lock: AppGroupFileLock(directoryURL: layout.authStoreDirectoryURL),
      credentialStorage: hybridCreds,
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: layout.authStoreDirectoryURL),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: privateInstallDir),
      sharedMetadataStorage: FileSharedMetadataStorage(
        directoryURL: sharedMetadataDir,
        shareHandoffDirectoryURL: shareHandoffDir
      ),
      pendingRevocationStorage: FilePendingRevocationMarkerStorage(directoryURL: layout.authStoreDirectoryURL),
      sessionFactory: sessionFactory,
      appGroupDirectoryURL: layout.authStoreDirectoryURL
    )

    return buildServices(
      config: config,
      layout: layout,
      authStore: authStore,
      customCAStore: customCAStore,
      domainController: DriveDomainLifecycleController(
        config: config,
        client: SystemFileProviderDomainManagerClient()
      ),
      materializedClient: SystemFileProviderMaterializedAndEvictionClient(),
      xpcClient: SystemDriveExtensionXPCClient(config: config),
      urlOpener: SystemDriveURLOpener(),
      pasteboard: SystemCLIPasteboardWriter(),
      fileOpener: SystemCLIFileOpener(),
      io: io,
      currentDirectoryProvider: { FileManager.default.currentDirectoryPath },
      homeDirectoryURL: FileManager.default.homeDirectoryForCurrentUser,
      appVersion: appVersion,
      clock: { Date() }
    )
  }

  /// Builds a fully deterministic service graph with injectable boundaries for `CLITests`.
  public static func makeForTesting(
    config: OutpostDriveMacConfig,
    layout: OutpostDriveAppGroupLayout,
    authStore: OutpostAuthStoreCore,
    customCAStore: OutpostDriveCustomCAStore,
    domainController: DriveDomainLifecycleController,
    materializedClient: FileProviderMaterializedAndEvictionClient,
    xpcClient: DriveExtensionXPCClient?,
    urlOpener: DriveURLOpening,
    pasteboard: DrivePasteboardWriting,
    fileOpener: CLIFileOpening,
    io: CLIStandardIO,
    currentDirectoryProvider: @escaping @Sendable () -> String,
    homeDirectoryURL: URL,
    appVersion: String = "0.1.0",
    clock: @escaping @Sendable () -> Date = { Date() }
  ) -> OutpostDriveCLIServices {
    buildServices(
      config: config,
      layout: layout,
      authStore: authStore,
      customCAStore: customCAStore,
      domainController: domainController,
      materializedClient: materializedClient,
      xpcClient: xpcClient,
      urlOpener: urlOpener,
      pasteboard: pasteboard,
      fileOpener: fileOpener,
      io: io,
      currentDirectoryProvider: currentDirectoryProvider,
      homeDirectoryURL: homeDirectoryURL,
      appVersion: appVersion,
      clock: clock
    )
  }

  private static func buildServices(
    config: OutpostDriveMacConfig,
    layout: OutpostDriveAppGroupLayout,
    authStore: OutpostAuthStoreCore,
    customCAStore: OutpostDriveCustomCAStore,
    domainController: DriveDomainLifecycleController,
    materializedClient: FileProviderMaterializedAndEvictionClient,
    xpcClient: DriveExtensionXPCClient?,
    urlOpener: DriveURLOpening,
    pasteboard: DrivePasteboardWriting,
    fileOpener: CLIFileOpening,
    io: CLIStandardIO,
    currentDirectoryProvider: @escaping @Sendable () -> String,
    homeDirectoryURL: URL,
    appVersion: String,
    clock: @escaping @Sendable () -> Date
  ) -> OutpostDriveCLIServices {
    let preferencesStore = DrivePreferencesStore(layout: layout)
    let updateCheckStateStore = DriveUpdateCheckStateStore(layout: layout)
    let availableOfflineMarksStore = AvailableOfflineMarksStore(layout: layout)
    let trashHoldStore = TrashHoldStore(layout: layout)
    let conflictResolutionIntentStore = ConflictResolutionIntentStore(layout: layout)
    let conflictHandoffStore = FileProviderConflictHandoffStore(
      rootDirectoryURL: layout.fileProviderConflictsDirectoryURL
    )
    let fileProviderStateStore = FileProviderStateStore(
      rootDirectoryURL: layout.fileProviderStateDirectoryURL
    )
    let controlStateStore = ControlStateStore(layout: layout)

    let diskUsageService = DriveDiskUsageAndProgressService(
      domainController: domainController,
      client: materializedClient,
      availableOfflineMarksStore: availableOfflineMarksStore,
      fileProviderStateStore: fileProviderStateStore,
      clock: clock
    )

    let updateChecker = try? DriveUpdateChecker(
      currentVersionString: appVersion,
      preferencesStore: preferencesStore,
      stateStore: updateCheckStateStore,
      clock: clock
    )

    let controlPlane = DriveControlPlane(
      config: config,
      layout: layout,
      authStore: authStore,
      customCAStore: customCAStore,
      domainController: domainController,
      controlStateStore: controlStateStore,
      availableOfflineMarksStore: availableOfflineMarksStore,
      trashHoldStore: trashHoldStore,
      conflictHandoffStore: conflictHandoffStore,
      fileProviderStateStore: fileProviderStateStore,
      xpcClient: xpcClient,
      urlOpener: urlOpener,
      appVersion: appVersion,
      cacheStatusProvider: { account in
        try? await diskUsageService.snapshot(forAccount: account)
      },
      updateNoticeProvider: {
        // Respect admin `external_lookups = false`: never fabricate `externalLookupsEnabled = true`.
        // Read the authoritative update notice persisted by the companion app / update checker.
        StatusSnapshotStore(layout: layout).load()?.updateNotice
      },
      clock: clock
    )

    let offlineService = DriveOfflineAndEvictionService(
      domainController: domainController,
      client: materializedClient,
      availableOfflineMarksStore: availableOfflineMarksStore,
      fileProviderStateStore: fileProviderStateStore,
      xpcClient: xpcClient,
      clock: clock
    )

    let authenticatedHTTPClient = DriveAuthenticatedHTTPClient(
      authStore: authStore,
      customCAStore: customCAStore,
      controlStateStore: controlStateStore,
      domainController: domainController,
      clock: clock
    )

    let conflictService = DriveConflictResolutionService(
      httpClient: authenticatedHTTPClient,
      conflictHandoffStore: conflictHandoffStore,
      conflictResolutionIntentStore: conflictResolutionIntentStore,
      trashHoldStore: trashHoldStore,
      domainController: domainController,
      xpcClient: xpcClient,
      clock: clock
    )

    let shareService = DriveShareLinkService(
      httpClient: authenticatedHTTPClient,
      fileProviderStateStore: fileProviderStateStore,
      domainController: domainController
    )

    let oauthService = DriveOAuthService(
      authStore: authStore,
      customCAStore: customCAStore,
      controlStateStore: controlStateStore,
      urlOpener: urlOpener,
      clock: clock
    )

    let revocationCoordinator = DriveRevocationCoordinator(
      layout: layout,
      authStore: authStore,
      domainController: domainController,
      controlStateStore: controlStateStore,
      availableOfflineMarksStore: availableOfflineMarksStore,
      trashHoldStore: trashHoldStore,
      conflictResolutionIntentStore: conflictResolutionIntentStore,
      conflictHandoffStore: conflictHandoffStore,
      fileProviderStateStore: fileProviderStateStore,
      clock: clock
    )

    let signOutCoordinator = DriveSignOutCoordinator(
      layout: layout,
      authStore: authStore,
      customCAStore: customCAStore,
      domainController: domainController,
      controlStateStore: controlStateStore,
      availableOfflineMarksStore: availableOfflineMarksStore,
      trashHoldStore: trashHoldStore,
      conflictResolutionIntentStore: conflictResolutionIntentStore,
      conflictHandoffStore: conflictHandoffStore,
      fileProviderStateStore: fileProviderStateStore,
      clock: clock
    )

    return OutpostDriveCLIServices(
      config: config,
      layout: layout,
      authStore: authStore,
      customCAStore: customCAStore,
      preferencesStore: preferencesStore,
      updateCheckStateStore: updateCheckStateStore,
      availableOfflineMarksStore: availableOfflineMarksStore,
      trashHoldStore: trashHoldStore,
      conflictResolutionIntentStore: conflictResolutionIntentStore,
      conflictHandoffStore: conflictHandoffStore,
      fileProviderStateStore: fileProviderStateStore,
      controlStateStore: controlStateStore,
      domainController: domainController,
      controlPlane: controlPlane,
      diskUsageService: diskUsageService,
      offlineService: offlineService,
      authenticatedHTTPClient: authenticatedHTTPClient,
      conflictService: conflictService,
      shareService: shareService,
      oauthService: oauthService,
      revocationCoordinator: revocationCoordinator,
      signOutCoordinator: signOutCoordinator,
      updateChecker: updateChecker,
      pasteboard: pasteboard,
      fileOpener: fileOpener,
      io: io,
      currentDirectoryProvider: currentDirectoryProvider,
      homeDirectoryURL: homeDirectoryURL,
      appVersion: appVersion,
      clock: clock
    )
  }

  /// Returns `nil` for capabilities when `external_lookups` is not durably cached
  /// so `DriveUpdateChecker` fails closed instead of ignoring an admin's External Lookups disablement.
  public static func cachedCapabilitiesSnapshot(authStore: OutpostAuthStoreCore) -> DriveCapabilitiesSnapshot? {
    nil
  }

  public func currentAccountKey() -> OutpostDriveAccountKey? {
    if let signedIn = authenticatedHTTPClient.currentAuthenticatedAccount() {
      return signedIn
    }
    if let lock = controlStateStore.load()?.lockState,
       lock.isLocked,
       let inst = lock.instanceUrl,
       let uid = lock.userId,
       !inst.isEmpty,
       !uid.isEmpty {
      return OutpostDriveAccountKey(instanceUrl: inst, userId: uid)
    }
    return nil
  }

  public func isSignedIn() -> Bool {
    if case .ok = authStore.readCredentials() {
      return true
    }
    return authStore.getSignInMarker().signedIn
  }
}

nonisolated(unsafe) private var gSavedTermiosForSignal = termios()
nonisolated(unsafe) private var gHasSavedTermiosForSignal: sig_atomic_t = 0

private func restoreTermiosOnSignal(_ sig: Int32) {
  if gHasSavedTermiosForSignal != 0 {
    var saved = gSavedTermiosForSignal
    _ = tcsetattr(STDIN_FILENO, TCSANOW, &saved)
    gHasSavedTermiosForSignal = 0
  }
  _ = signal(sig, SIG_DFL)
  _ = raise(sig)
}
