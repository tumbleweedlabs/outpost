import Foundation
import Observation
import OutpostAuthStoreCore
import OutpostDriveMacCore
import OutpostFileProviderCore

public enum UINoticeTone: String, Equatable, Sendable {
  case ok
  case info
  case warn
  case err
}

public struct UINotice: Equatable, Sendable, Identifiable {
  public let id: UUID
  public let tone: UINoticeTone
  public let message: String

  public init(id: UUID = UUID(), tone: UINoticeTone, message: String) {
    self.id = id
    self.tone = tone
    self.message = message
  }
}

public enum ConflictVersionSide: String, Equatable, Sendable {
  case local
  case server
}

public enum SignOutFlowState: Equatable, Sendable {
  case idle
  case confirmCleanSignOut
  case preflightBlocked(DriveSignOutPreflight)
  case dirtyHoldPending(SignOutDirtyHoldDocument)
  case lockedAccountConfirm
}

public struct RevokeShareTarget: Equatable, Identifiable, Sendable {
  public let link: DriveShareLink
  public var id: String { link.id }
  public init(link: DriveShareLink) { self.link = link }
}

public struct PendingConflictConfirmation: Equatable, Identifiable, Sendable {
  public let id: String
  public let title: String
  public let message: String
  public let confirmLabel: String
  public let isDestructive: Bool
  public let isBulk: Bool
  public let targetId: String?
  public let action: DriveUnifiedResolutionAction
}

/// Thin `@MainActor @Observable` ViewModel over `OutpostDriveMacCore` powering all 5 tabs
/// of the macOS Outpost Drive Offline Manager popover.
///
/// Designed to be lazily constructed when the `NSPopover` opens and torn down completely
/// on dismiss (`popoverDidClose`) so idle memory stays minimal.
@MainActor
@Observable
public final class OfflineManagerViewModel {
  public let runtime: OutpostDriveAppRuntime

  // Navigation & global UI state
  public var selectedTab: OpenUITab
  public var highlightedItemId: String?
  public var busyAction: String?
  public var notice: UINotice?

  // Status & Offline snapshots
  public var statusSnapshot: DriveStatusSnapshot?
  public var cacheSnapshot: DriveCacheStatusSnapshot?
  public var availableOfflineMarks: [AvailableOfflineMark] = []
  public var offlineError: String?
  public var preservedDirtyBanner: PreservedDirtyRestoreBanner?

  // Conflicts & Trash-impact holds
  public var conflicts: [DriveUnifiedConflictItem] = []
  public var conflictsError: String?
  public var pendingConflictConfirmation: PendingConflictConfirmation?

  // Share Links
  public var shareLifecycle: DriveShareLinkLifecycle = .current
  public var shares: [DriveShareLink] = []
  public var sharesLoading: Bool = false
  public var sharesLoaded: Bool = false
  public var sharesError: String?
  public var isCreateShareSheetPresented: Bool = false
  public var createShareTargetRelativePath: String = ""
  public var createShareLabel: String = ""
  public var createShareExpiryPreset: ShareLinkExpiryPreset = .never
  public var createSharePassword: String = ""
  public var createShareValidationError: String?
  public var sharePendingRevoke: RevokeShareTarget?
  public var revokeShareError: String?

  // Preferences, Custom CA, CLI, Update & Diagnostics
  public var preferences: DrivePreferencesDocument
  public var launchAtLoginStatus: LaunchAtLoginStatus
  public var launchAtLoginError: String?
  public var customCACertificate: CustomCACertificateDocument?
  public var cliInstallStatus: CLIInstallStatus = .notInstalled
  public var updateStatus: DriveUpdateStatus?
  public var diagnosticsReport: DriveDiagnosticsReport?

  // Sign-In & Data-Loss-Safe Sign-Out flows
  public var isSignInSheetPresented: Bool = false
  public var signInInstanceURL: String = ""
  public var signInError: String?
  public var isSigningIn: Bool = false
  public var signOutFlowState: SignOutFlowState = .idle
  public var signOutError: String?
  public var pendingSignInAfterSignOutDismiss: Bool = false

  private var sharesRequestToken: UInt64 = 0

  public init(
    runtime: OutpostDriveAppRuntime,
    initialTab: OpenUITab = .status,
    highlightedItemId: String? = nil
  ) {
    self.runtime = runtime
    self.selectedTab = initialTab
    self.highlightedItemId = highlightedItemId
    self.statusSnapshot = runtime.latestStatusSnapshot ?? runtime.statusSnapshotStore.load()
    self.cacheSnapshot = runtime.latestCacheSnapshot
    self.preservedDirtyBanner = runtime.latestPreservedDirtyBanner
    self.preferences = runtime.preferencesStore.load()
    self.launchAtLoginStatus = runtime.launchAtLoginStatus
    self.launchAtLoginError = runtime.launchAtLoginError
    self.customCACertificate = runtime.customCAStore.load()
    self.isSigningIn = runtime.browserSignInState.isSigningIn
    self.signInError = runtime.browserSignInState.errorMessage
    self.updateStatus = runtime.latestUpdateStatus ?? runtime.updateChecker.currentStatus(
      signedIn: runtime.authStore.getSignInMarker().signedIn,
      capabilities: runtime.latestCapabilities
    )
    self.diagnosticsReport = runtime.controlPlane.diagnosticsSnapshotStore.load()
    refreshCLIInstallStatus()
    refreshLocalAccountState()
  }

  public func cancelTransientTasks() {
    // Browser OAuth sign-in is owned by `OutpostDriveAppRuntime` so closing a `.transient`
    // popover when the browser takes focus NEVER cancels an active sign-in (H2).
  }

  // MARK: - Derived Properties

  public var isSignedIn: Bool {
    guard let state = statusSnapshot?.connectionState else {
      return runtime.authStore.getSignInMarker().signedIn
    }
    return state != .signedOut && state != .locked
  }

  public var isLocked: Bool {
    statusSnapshot?.connectionState == .locked || runtime.controlStateStore.isLocked()
  }

  public var isPaused: Bool {
    statusSnapshot?.isPaused ?? runtime.controlStateStore.isPaused()
  }

  public var accountKey: OutpostDriveAccountKey? {
    statusSnapshot?.account ?? runtime.httpClient.currentAuthenticatedAccount()
  }

  public var instanceURL: String? {
    accountKey?.instanceUrl
      ?? runtime.httpClient.currentInstanceURL()
      ?? runtime.controlStateStore.load()?.lockState.instanceUrl
  }

  public var lockReason: String? {
    runtime.controlStateStore.load()?.lockState.reason ?? statusSnapshot?.lastError
  }

  public var domainRegistrationError: String? {
    runtime.latestDomainRegistrationError
  }

  public var hasLockedPreservedDirtyFiles: Bool {
    guard let lock = runtime.controlStateStore.load()?.lockState else { return false }
    guard let path = lock.preservedDirtyPath, !path.isEmpty else { return false }
    let filter = PreservedDirtyDataFilter(
      layout: runtime.layout,
      securityAccessor: runtime.securityAccessor
    )
    if let listed = try? filter.listStagedRelativePaths(
      atPath: path,
      bookmarkBase64: lock.preservedDirtyBookmarkBase64
    ) {
      return !listed.relativePaths.isEmpty
    }
    return false
  }

  public var syncConflictCount: Int {
    conflicts.filter { !$0.isTrashImpactHold }.count
  }

  public var trashHoldCount: Int {
    conflicts.filter(\.isTrashImpactHold).count
  }

  public var totalIssuesCount: Int {
    let fromList = conflicts.count
    let fromStatus = (statusSnapshot?.conflictsCount ?? 0) + (statusSnapshot?.trashHoldsCount ?? 0)
    return max(fromList, fromStatus)
  }

  public var menuBarPresentation: MenuBarStatusPresentation {
    .from(snapshot: statusSnapshot)
  }

  public var cliBinaryURL: URL {
    CLIInstallHelper.bundledCLIBinaryURL(appBundleURL: runtime.appBundleURL)
  }

  public var cliInstallCommand: String {
    let dest = preferences.cliInstallDirectoryPath ?? CLIInstallHelper.defaultInstallDirectory
    return CLIInstallHelper.copyableSymlinkCommand(
      cliBinaryURL: cliBinaryURL,
      destinationDirectory: dest
    )
  }

  public var mountpointDisplayPath: String {
    OutpostDriveFormatting.shortDisplayPath(statusSnapshot?.mountpoint)
  }

  public var compatibilityState: DriveCompatibilityState? {
    statusSnapshot?.compatibility ?? runtime.controlStateStore.load()?.compatibilityState
  }

  public var appVersion: String {
    runtime.appVersion
  }

  // MARK: - Live Snapshot Ingestion & Refresh

  public func applyStatusSnapshot(_ snapshot: DriveStatusSnapshot) {
    statusSnapshot = snapshot
    refreshLocalAccountState()
  }

  public func applyCacheSnapshot(_ snapshot: DriveCacheStatusSnapshot?) {
    cacheSnapshot = snapshot
  }

  public func applyUpdateStatus(_ status: DriveUpdateStatus) {
    updateStatus = status
  }

  public func applyPreservedDirtyBanner(_ banner: PreservedDirtyRestoreBanner?) {
    preservedDirtyBanner = banner
  }

  public func retryRestorePreservedDirtyFiles() async {
    await runBusy("restore_preserved_dirty") {
      let banner = await self.runtime.attemptRestorePreservedDirtyFiles()
      self.preservedDirtyBanner = banner
      if let banner {
        self.setNotice(banner.isPending ? .warn : .ok, banner.message)
      }
      await self.refreshStatusAndCache()
    }
  }

  public func dismissPreservedDirtyBanner() {
    runtime.dismissPreservedDirtyBanner()
    preservedDirtyBanner = nil
  }

  public func revealPreservedDirtyFolder() {
    guard let path = preservedDirtyBanner?.preservedPath, !path.isEmpty else { return }
    let url = URL(fileURLWithPath: path, isDirectory: true)
    if !runtime.workspaceOpener.openInFinder(url: url) {
      setNotice(.warn, "Could not open the preserved unsaved files folder in Finder.")
    }
  }

  public func applySignInState(_ state: DriveBrowserSignInState) {
    isSigningIn = state.isSigningIn
    signInError = state.errorMessage
    if let completedURL = state.completedInstanceURL {
      isSignInSheetPresented = false
      if let err = state.errorMessage {
        setNotice(.warn, err)
      } else {
        setNotice(.ok, "Signed in to \(completedURL).")
      }
      runtime.clearCompletedSignInState()
      Task { await refreshAll() }
    }
  }

  public func selectTab(_ tab: OpenUITab, highlightItemId: String? = nil) async {
    selectedTab = tab
    if let highlightItemId {
      highlightedItemId = highlightItemId
    }
    notice = nil
    switch tab {
    case .status:
      await refreshStatusAndCache()
    case .offline:
      await refreshOfflineTab()
    case .conflicts:
      refreshConflicts()
    case .shares:
      await refreshShares()
    case .preferences:
      refreshPreferencesState()
    }
  }

  public func refreshAll() async {
    await refreshStatusAndCache()
    refreshLocalAccountState()
    refreshPreferencesState()
    if selectedTab == .shares && isSignedIn {
      await refreshShares()
    }
  }

  public func refreshStatusAndCache() async {
    let snap = await runtime.controlPlane.status()
    statusSnapshot = snap
    if isSignedIn && !isLocked {
      if let cache = try? await runtime.diskUsageService.snapshot(forAccount: accountKey) {
        cacheSnapshot = cache
        offlineError = nil
      }
    } else {
      cacheSnapshot = nil
    }
    refreshLocalAccountState()
  }

  public func refreshOfflineTab() async {
    await refreshStatusAndCache()
    if let cache = cacheSnapshot, cache.availableOfflineMarksCorrupted {
      offlineError = "Available Offline marks could not be read safely."
    } else {
      offlineError = nil
    }
  }

  public func refreshConflicts() {
    conflicts = runtime.conflictService.listConflicts(forAccount: accountKey)
    if case .corrupted(let reason) = runtime.trashHoldStore.readStatus() {
      conflictsError = "Could not read Trash-impact holds safely: \(reason)"
    } else {
      conflictsError = nil
    }
  }

  public func refreshPreferencesState() {
    preferences = runtime.preferencesStore.load()
    launchAtLoginStatus = runtime.launchAtLoginCoordinator.currentStatus
    launchAtLoginError = runtime.launchAtLoginError
    customCACertificate = runtime.customCAStore.load()
    updateStatus = runtime.latestUpdateStatus ?? runtime.updateChecker.currentStatus(
      signedIn: isSignedIn,
      capabilities: runtime.latestCapabilities
    )
    refreshCLIInstallStatus()
    if let existingHold = try? runtime.signOutCoordinator.pendingDirtyHold() {
      signOutFlowState = .dirtyHoldPending(existingHold)
    }
  }

  private func refreshLocalAccountState() {
    availableOfflineMarks = runtime.offlineService.listAvailableOfflineMarks(forAccount: accountKey)
    refreshConflicts()
  }

  private func refreshCLIInstallStatus() {
    let dirPath = preferences.cliInstallDirectoryPath ?? CLIInstallHelper.defaultInstallDirectory
    let dirURL = URL(fileURLWithPath: dirPath, isDirectory: true)
    cliInstallStatus = CLIInstallHelper.inspectStatus(
      inDirectory: dirURL,
      expectedTargetURL: cliBinaryURL
    )
  }

  // MARK: - Tab 1: Status Actions

  public func togglePauseSync() async {
    await runBusy("sync_control") {
      if self.isPaused {
        _ = try await self.runtime.controlPlane.resume(by: .app)
        self.setNotice(.ok, "Sync resumed.")
      } else {
        _ = try await self.runtime.controlPlane.pause(by: .app)
        self.setNotice(.info, "Sync paused. Revocation protection stays active.")
      }
      await self.refreshStatusAndCache()
    }
  }

  public func syncNow() async {
    await runBusy("sync_now") {
      _ = try await self.runtime.controlPlane.syncNow(path: nil, waitForStabilization: false)
      self.setNotice(.ok, "Sync triggered.")
      await self.refreshStatusAndCache()
    }
  }

  public func openInFinder() async {
    let mountURL: URL?
    if let live = try? await runtime.domainController.mountpointURL() {
      mountURL = live
    } else if let path = statusSnapshot?.mountpoint, !path.isEmpty {
      mountURL = URL(fileURLWithPath: path, isDirectory: true)
    } else {
      mountURL = nil
    }
    guard let mountURL else {
      setNotice(.warn, "Outpost Drive is not mounted in Finder yet.")
      return
    }
    if !runtime.workspaceOpener.openInFinder(url: mountURL) {
      setNotice(.err, "Could not open Outpost Drive in Finder.")
    }
  }

  public func openDriveInBrowser() {
    guard let base = instanceURL,
          let url = URL(string: "\(OutpostDriveAccountKey.normalizeInstanceUrl(base))/drive") else {
      setNotice(.warn, "No Outpost Instance URL is configured.")
      return
    }
    _ = runtime.workspaceOpener.openWebURL(url)
  }

  public func openReleaseNotes(_ urlString: String) {
    guard let url = URL(string: urlString) else { return }
    _ = runtime.workspaceOpener.openWebURL(url)
  }

  // MARK: - Tab 2: Offline Actions

  public func addAvailableOfflineFolder() async {
    guard isSignedIn && !isLocked else {
      setNotice(.warn, "Sign in before marking folders \(OutpostDriveVocabulary.availableOffline).")
      return
    }
    guard let mountURL = await resolveMountpointURL() else {
      setNotice(.warn, "Outpost Drive mountpoint is not available yet.")
      return
    }
    guard let pickedURL = await runtime.filePanelPresenter.pickFolderInsideDrive(mountpointURL: mountURL) else {
      return
    }
    guard let relPath = DriveMountpointPathValidator.relativePath(
      of: pickedURL,
      insideMountpoint: mountURL,
      allowRoot: false
    ) else {
      setNotice(.warn, "Choose a folder inside Outpost Drive to mark \(OutpostDriveVocabulary.availableOffline).")
      return
    }

    await runBusy("add_offline_folder") {
      let mark = try await self.runtime.offlineService.markAvailableOffline(
        path: relPath,
        by: .app,
        account: self.accountKey
      )
      self.setNotice(.ok, "Marked '\(mark.itemName)' \(OutpostDriveVocabulary.availableOffline).")
      await self.refreshOfflineTab()
    }
  }

  public func freeUpSpace(itemId: String) async {
    await runBusy("free_up_space_item") {
      do {
        let result = try await self.runtime.offlineService.freeUpSpace(
          itemId: itemId,
          account: self.accountKey
        )
        if let firstFailure = result.failures.first {
          self.setNotice(.warn, firstFailure.message)
        } else if result.freedBytes > 0 {
          self.setNotice(
            .ok,
            "Freed \(OutpostDriveFormatting.formatBytes(result.freedBytes))."
          )
        } else {
          self.setNotice(.ok, "Removed \(OutpostDriveVocabulary.availableOffline) mark and requested space reclaim.")
        }
        await self.refreshOfflineTab()
      } catch let err as DriveEvictionError {
        let tone: UINoticeTone
        switch err {
        case .unsyncedEdits, .fileInUse, .coveredByAvailableOfflineFolder:
          tone = .warn
        default:
          tone = .err
        }
        self.setNotice(tone, err.localizedDescription)
        await self.refreshOfflineTab()
      }
    }
  }

  public func freeUpSpaceAll() async {
    await runBusy("free_up_space_all") {
      do {
        let result = try await self.runtime.offlineService.freeUpSpaceAll(forAccount: self.accountKey)
        if !result.failures.isEmpty {
          let detail = result.failures.first?.message ?? "Some files could not be evicted."
          self.setNotice(
            .warn,
            "Freed \(OutpostDriveFormatting.formatBytes(result.freedBytes)); skipped \(result.failures.count) item(s): \(detail)"
          )
        } else if result.evictedItemIds.isEmpty {
          self.setNotice(.info, "No disposable cached files to free; \(OutpostDriveVocabulary.availableOffline) items were kept.")
        } else {
          self.setNotice(
            .ok,
            "Freed \(OutpostDriveFormatting.formatBytes(result.freedBytes)) across \(result.evictedItemIds.count) cached item(s)."
          )
        }
        await self.refreshOfflineTab()
      } catch let err as DriveEvictionError {
        self.setNotice(.warn, err.localizedDescription)
        await self.refreshOfflineTab()
      }
    }
  }

  // MARK: - Tab 3: Conflicts & Trash-Impact Holds

  public func quickLookConflictVersion(_ conflict: DriveSyncConflictSummary, version: ConflictVersionSide) {
    let url = version == .local ? conflict.localFileURL : conflict.serverFileURL
    guard let url else {
      setNotice(.warn, version == .local ? "Local file copy is unavailable." : "Server copy is not staged locally.")
      return
    }
    if !runtime.workspaceOpener.previewQuickLook(urls: [url]) {
      setNotice(.warn, "Could not preview '\(url.lastPathComponent)' in Quick Look.")
    }
  }

  public func openConflictVersion(_ conflict: DriveSyncConflictSummary, version: ConflictVersionSide) {
    let url = version == .local ? conflict.localFileURL : conflict.serverFileURL
    guard let url else {
      setNotice(.warn, version == .local ? "Local file copy is unavailable." : "Server copy is not staged locally.")
      return
    }
    // Open a read-only temporary copy so external editors never mutate staged conflict bytes (L12).
    let targetToOpen = makeReadOnlyPreviewCopy(of: url, prefix: "\(conflict.conflictId)-\(version.rawValue)") ?? url
    if !runtime.workspaceOpener.openFile(targetToOpen) {
      setNotice(.warn, "Could not open '\(url.lastPathComponent)'.")
    }
  }

  private func makeReadOnlyPreviewCopy(of sourceURL: URL, prefix: String) -> URL? {
    let fm = FileManager.default
    let previewDir = runtime.layout.conflictPreviewsDirectoryURL
    try? fm.createDirectory(at: previewDir, withIntermediateDirectories: true)
    var mutableDir = previewDir
    var dirValues = URLResourceValues()
    dirValues.isExcludedFromBackup = true
    try? mutableDir.setResourceValues(dirValues)

    let safePrefix = prefix.replacingOccurrences(of: "/", with: "-")
    let destURL = previewDir.appendingPathComponent("\(safePrefix)-\(sourceURL.lastPathComponent)", isDirectory: false)
    if fm.fileExists(atPath: destURL.path) {
      try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: destURL.path)
      try? fm.removeItem(at: destURL)
    }
    do {
      try fm.copyItem(at: sourceURL, to: destURL)
      var mutableDest = destURL
      var fileValues = URLResourceValues()
      fileValues.isExcludedFromBackup = true
      try? mutableDest.setResourceValues(fileValues)
      try fm.setAttributes([.posixPermissions: 0o444], ofItemAtPath: destURL.path)
      return destURL
    } catch {
      return nil
    }
  }

  public func requestConflictResolution(
    item: DriveUnifiedConflictItem,
    action: DriveUnifiedResolutionAction
  ) {
    let label = item.itemPath ?? item.itemName
    switch action {
    case .keepMine:
      let (title, message): (String, String)
      if case .syncConflict(let conflict) = item {
        switch conflict.mutationKind {
        case .itemTrash:
          title = "Move server's file to \(OutpostDriveVocabulary.trash)?"
          message = "Move the newer server version of \"\(label)\" to \(OutpostDriveVocabulary.trash)."
        case .itemMove:
          title = "Apply your move?"
          message = "Move \"\(label)\" to your chosen destination on the server."
        case .itemRename:
          title = "Apply your rename?"
          message = "Rename the server item to \"\(conflict.itemName)\"."
        default:
          title = "Replace server version?"
          message = "Upload your local version of \"\(label)\" and overwrite the server's version."
        }
      } else {
        title = "Replace server version?"
        message = "Keep your local version of \"\(label)\" and overwrite the server's version."
      }
      pendingConflictConfirmation = PendingConflictConfirmation(
        id: "one-\(item.id)-keep_mine",
        title: title,
        message: message,
        confirmLabel: "Keep mine",
        isDestructive: true,
        isBulk: false,
        targetId: item.id,
        action: .keepMine
      )
    case .keepServer:
      let (title, message): (String, String)
      if case .syncConflict(let conflict) = item {
        if conflict.conflictKind == .editVsRemoteDelete {
          title = "Delete your local copy?"
          message = "\"\(label)\" was deleted on the server. Keeping the server's state will remove your local copy."
        } else if conflict.mutationKind == .itemTrash {
          title = "Keep the server's file?"
          message = "Cancel your local deletion and keep the server's newer version of \"\(label)\"."
        } else {
          title = "Replace your local version?"
          message = "Discard your local edits to \"\(label)\" and replace them with the server's version."
        }
      } else {
        title = "Replace your local version?"
        message = "Discard your local edits to \"\(label)\" and replace them with the server's version."
      }
      pendingConflictConfirmation = PendingConflictConfirmation(
        id: "one-\(item.id)-keep_server",
        title: title,
        message: message,
        confirmLabel: "Keep the server's",
        isDestructive: true,
        isBulk: false,
        targetId: item.id,
        action: .keepServer
      )
    case .confirmTrashAndRevokeShares:
      let countText: String
      if case .trashImpactHold(let hold) = item {
        countText = hold.affectedShareCount == 1
          ? "1 active Share Link"
          : "\(hold.affectedShareCount) active Share Links"
      } else {
        countText = "active Share Links"
      }
      pendingConflictConfirmation = PendingConflictConfirmation(
        id: "one-\(item.id)-trash",
        title: "Move to Trash & revoke Share Links?",
        message: "Moving \"\(label)\" to Trash will immediately revoke \(countText).",
        confirmLabel: "Move to Trash & revoke Share Links",
        isDestructive: true,
        isBulk: false,
        targetId: item.id,
        action: .confirmTrashAndRevokeShares
      )
    case .keepBoth, .keepFile:
      Task {
        await resolveConflict(id: item.id, action: action)
      }
    }
  }

  public func requestBulkConflictResolution(_ action: DriveUnifiedResolutionAction) {
    let syncItems = conflicts.compactMap { item -> DriveSyncConflictSummary? in
      if case .syncConflict(let summary) = item, summary.allowedActions.contains(action) {
        return summary
      }
      return nil
    }
    let count = syncItems.count
    guard count > 0 else { return }
    let noun = count == 1 ? "1 sync conflict" : "\(count) sync conflicts"
    switch action {
    case .keepMine:
      let trashCount = syncItems.filter { $0.mutationKind == .itemTrash }.count
      let trashNote = trashCount > 0
        ? " This includes moving \(trashCount) server item(s) to \(OutpostDriveVocabulary.trash)."
        : ""
      pendingConflictConfirmation = PendingConflictConfirmation(
        id: "bulk-keep_mine",
        title: "Keep your version for all conflicts?",
        message: "Apply your local version for \(noun), overwriting server changes.\(trashNote)",
        confirmLabel: "Keep mine (all)",
        isDestructive: true,
        isBulk: true,
        targetId: nil,
        action: .keepMine
      )
    case .keepServer:
      let deleteLocalCount = syncItems.filter { $0.conflictKind == .editVsRemoteDelete }.count
      let deleteNote = deleteLocalCount > 0
        ? " This will delete \(deleteLocalCount) local copy/copies that were removed on the server."
        : ""
      pendingConflictConfirmation = PendingConflictConfirmation(
        id: "bulk-keep_server",
        title: "Keep the server's version for all conflicts?",
        message: "Replace your local changes with the server version for \(noun).\(deleteNote)",
        confirmLabel: "Keep the server's (all)",
        isDestructive: true,
        isBulk: true,
        targetId: nil,
        action: .keepServer
      )
    case .keepBoth:
      Task {
        await resolveAllConflicts(action: .keepBoth)
      }
    default:
      break
    }
  }

  public func confirmPendingConflictResolution() async {
    guard let pending = pendingConflictConfirmation else { return }
    pendingConflictConfirmation = nil
    if pending.isBulk {
      await resolveAllConflicts(action: pending.action)
    } else if let targetId = pending.targetId {
      await resolveConflict(id: targetId, action: pending.action)
    }
  }

  public func resolveConflict(id: String, action: DriveUnifiedResolutionAction) async {
    await runBusy("resolve_conflict") {
      let result = try await self.runtime.conflictService.resolve(
        id: id,
        action: action,
        by: .app,
        account: self.accountKey
      )
      switch action {
      case .keepMine:
        self.setNotice(.ok, "Kept your version and uploaded to Outpost.")
      case .keepServer:
        self.setNotice(.ok, "Kept the server's version.")
      case .keepBoth:
        if let copy = result.conflictCopyFilename {
          self.setNotice(.ok, "Saved both versions (local copy: \(copy)).")
        } else {
          self.setNotice(.ok, "Saved both versions.")
        }
      case .confirmTrashAndRevokeShares:
        self.setNotice(.ok, "Moved to Trash and revoked Share Links.")
      case .keepFile:
        self.setNotice(.ok, "Kept file and preserved active Share Links.")
      }
      await self.refreshStatusAndCache()
    }
  }

  public func resolveAllConflicts(action: DriveUnifiedResolutionAction) async {
    await runBusy("resolve_conflicts_bulk") {
      let report = await self.runtime.conflictService.resolveAll(
        action: action,
        by: .app,
        account: self.accountKey
      )
      if report.failures.isEmpty {
        self.setNotice(.ok, "Resolved \(report.resolved.count) conflict(s).")
      } else {
        let firstErr = report.failures.first?.message ?? "Some items could not be resolved."
        self.setNotice(
          .warn,
          "Resolved \(report.resolved.count); \(report.failures.count) failed: \(firstErr)"
        )
      }
      await self.refreshStatusAndCache()
    }
  }

  // MARK: - Tab 4: Share Links

  public func setShareLifecycle(_ lifecycle: DriveShareLinkLifecycle) async {
    shareLifecycle = lifecycle
    await refreshShares()
  }

  public func refreshShares() async {
    sharesRequestToken &+= 1
    let token = sharesRequestToken
    let requestedLifecycle = shareLifecycle

    guard isSignedIn && !isLocked else {
      shares = []
      sharesLoaded = true
      sharesError = nil
      return
    }
    sharesLoading = true
    defer {
      if sharesRequestToken == token {
        sharesLoading = false
      }
    }
    do {
      let list = try await runtime.shareLinkService.listShareLinks(lifecycle: requestedLifecycle)
      guard sharesRequestToken == token else { return }
      shares = list
      sharesError = nil
      sharesLoaded = true
    } catch {
      guard sharesRequestToken == token else { return }
      sharesError = error.localizedDescription
      sharesLoaded = true
    }
  }

  public func presentCreateShareSheet() {
    createShareTargetRelativePath = ""
    createShareLabel = ""
    createShareExpiryPreset = .never
    createSharePassword = ""
    createShareValidationError = nil
    isCreateShareSheetPresented = true
  }

  public func pickShareTarget(canChooseFiles: Bool, canChooseDirectories: Bool) async {
    guard let mountURL = await resolveMountpointURL() else {
      createShareValidationError = "Outpost Drive is not mounted in Finder yet."
      return
    }
    guard let pickedURL = await runtime.filePanelPresenter.pickShareTarget(
      mountpointURL: mountURL,
      canChooseFiles: canChooseFiles,
      canChooseDirectories: canChooseDirectories
    ) else {
      return
    }
    guard let relPath = DriveMountpointPathValidator.relativePath(
      of: pickedURL,
      insideMountpoint: mountURL,
      allowRoot: false
    ) else {
      createShareValidationError = "Choose a file or folder inside Outpost Drive."
      return
    }
    createShareTargetRelativePath = relPath
    createShareValidationError = nil
  }

  @discardableResult
  public func createShareLink(
    relativePath: String,
    label: String,
    expiryPreset: ShareLinkExpiryPreset,
    password: String
  ) async -> Bool {
    let trimmedPath = relativePath.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedPath.isEmpty else {
      createShareValidationError = "Choose a file or folder inside Outpost Drive first."
      return false
    }
    if !password.isEmpty && password.count < 8 {
      createShareValidationError = "Share Link password must be at least 8 characters."
      return false
    }
    createShareValidationError = nil

    var createdOK = false
    await runBusy("create_share") {
      do {
        let expiresAt = OutpostDriveFormatting.computeShareExpiryISO8601(expiryPreset)
        let created = try await self.runtime.shareLinkService.createShareLink(
          forPath: trimmedPath,
          label: label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : label.trimmingCharacters(in: .whitespacesAndNewlines),
          password: password.isEmpty ? nil : password,
          expiresAt: expiresAt
        )
        createdOK = true
        self.isCreateShareSheetPresented = false
        if let url = self.runtime.shareLinkService.copyableURL(for: created),
           self.runtime.pasteboard.copyString(url) {
          self.setNotice(.ok, "\(OutpostDriveVocabulary.shareLink) created and copied to clipboard.")
        } else {
          self.setNotice(.ok, "\(OutpostDriveVocabulary.shareLink) created.")
        }
        await self.refreshShares()
      } catch {
        self.createShareValidationError = error.localizedDescription
      }
    }
    return createdOK
  }

  public func copyShareLink(_ link: DriveShareLink) {
    guard let url = runtime.shareLinkService.copyableURL(for: link) else {
      setNotice(.warn, "This \(OutpostDriveVocabulary.shareLink) cannot be copied.")
      return
    }
    if runtime.pasteboard.copyString(url) {
      setNotice(.ok, "Copied \(OutpostDriveVocabulary.shareLink) to clipboard.")
    } else {
      setNotice(.err, "Could not write \(OutpostDriveVocabulary.shareLink) to clipboard.")
    }
  }

  public func requestRevokeShareLink(_ link: DriveShareLink) {
    revokeShareError = nil
    sharePendingRevoke = RevokeShareTarget(link: link)
  }

  public func revokeShareLink(id: String) async {
    revokeShareError = nil
    await runBusy("revoke_share") {
      do {
        try await self.runtime.shareLinkService.revokeShareLink(id: id)
        self.sharePendingRevoke = nil
        self.revokeShareError = nil
        self.setNotice(.ok, "\(OutpostDriveVocabulary.shareLink) revoked.")
        await self.refreshShares()
      } catch {
        self.revokeShareError = error.localizedDescription
      }
    }
  }

  // MARK: - Tab 5: Preferences, Custom CA, CLI & Diagnostics

  public func setLaunchAtLoginEnabled(_ enabled: Bool) {
    do {
      launchAtLoginStatus = try runtime.setLaunchAtLoginEnabled(enabled)
      launchAtLoginError = nil
      preferences = runtime.preferencesStore.load()
      if enabled && launchAtLoginStatus == .requiresApproval {
        setNotice(.info, "Approve Outpost Drive in System Settings → General → Login Items & Extensions.")
      } else {
        setNotice(.ok, enabled ? "Launch at Login enabled." : "Launch at Login disabled.")
      }
    } catch {
      preferences = runtime.preferencesStore.load()
      launchAtLoginStatus = runtime.launchAtLoginCoordinator.currentStatus
      launchAtLoginError = error.localizedDescription
      setNotice(.err, "Could not update Launch at Login: \(error.localizedDescription)")
    }
  }

  public func setUpdateCheckEnabled(_ enabled: Bool) async {
    do {
      preferences = try runtime.preferencesStore.setUpdateCheckEnabled(enabled)
      await runtime.refreshCapabilitiesAndPassiveUpdateCheck()
      updateStatus = runtime.latestUpdateStatus
      setNotice(.ok, enabled ? "Daily update check enabled." : "Daily update check disabled.")
    } catch {
      setNotice(.err, "Could not save update check preference: \(error.localizedDescription)")
    }
  }

  public func setNotificationsEnabled(_ enabled: Bool) {
    do {
      preferences = try runtime.preferencesStore.setNotificationsEnabled(enabled)
      setNotice(.ok, enabled ? "Clipboard notifications enabled." : "Clipboard notifications disabled.")
    } catch {
      setNotice(.err, "Could not save notification preference: \(error.localizedDescription)")
    }
  }

  public func pickCustomCACertificate() async {
    guard let pickedURL = await runtime.filePanelPresenter.pickCustomCAPEMFile() else {
      return
    }
    do {
      let result = try runtime.customCAPickerHelper.importPEMFile(at: pickedURL)
      customCACertificate = result.document
      preferences = runtime.preferencesStore.load()
      let bookmarkNote = result.bookmarkStored ? "" : " (copied to App Group; bookmark unavailable)"
      setNotice(
        .ok,
        "Loaded \(result.document.certificateCount) custom CA certificate(s) from \(result.document.sourceFilename ?? pickedURL.lastPathComponent)\(bookmarkNote)."
      )
    } catch {
      setNotice(.err, "Invalid PEM CA certificate: \(error.localizedDescription)")
    }
  }

  public func clearCustomCACertificate() {
    do {
      try runtime.customCAPickerHelper.clear()
      customCACertificate = nil
      preferences = runtime.preferencesStore.load()
      setNotice(.ok, "Cleared custom CA certificate; using macOS system roots.")
    } catch {
      setNotice(.err, "Could not clear custom CA certificate: \(error.localizedDescription)")
    }
  }

  public func copyCLIInstallCommand() {
    if runtime.pasteboard.copyString(cliInstallCommand) {
      setNotice(.ok, "Copied outpost-drive symlink command to clipboard.")
    } else {
      setNotice(.err, "Could not copy command to clipboard.")
    }
  }

  public func installCLIToPickedFolder() async {
    guard let dirURL = await runtime.filePanelPresenter.pickCLIInstallDirectory() else {
      return
    }
    do {
      let installedURL = try CLIInstallHelper.installSymlink(
        inDirectory: dirURL,
        cliBinaryURL: cliBinaryURL,
        preferencesStore: runtime.preferencesStore
      )
      preferences = runtime.preferencesStore.load()
      refreshCLIInstallStatus()
      setNotice(.ok, "Installed outpost-drive symlink at \(OutpostDriveFormatting.shortDisplayPath(installedURL.path)).")
    } catch {
      setNotice(.err, error.localizedDescription)
    }
  }

  public func runDiagnostics() async {
    await runBusy("diagnostics") {
      let report = await self.runtime.controlPlane.diagnostics()
      self.diagnosticsReport = report
      self.setNotice(
        report.overallOk ? .ok : .warn,
        report.overallOk ? "All diagnostics passed." : "Diagnostics found issues — review details below."
      )
    }
  }

  // MARK: - Sign-In & Data-Loss-Safe Sign-Out Flow

  public func presentSignInSheet() {
    signInInstanceURL = instanceURL ?? ""
    signInError = runtime.browserSignInState.errorMessage
    isSigningIn = runtime.browserSignInState.isSigningIn
    isSignInSheetPresented = true
  }

  public func startBrowserSignIn() {
    runtime.startBrowserSignIn(instanceUrl: signInInstanceURL)
    applySignInState(runtime.browserSignInState)
  }

  public func cancelBrowserSignIn() {
    runtime.cancelBrowserSignIn()
    isSigningIn = false
    signInError = nil
    isSignInSheetPresented = false
  }

  public func beginSignOutFlow() async {
    signOutError = nil
    // Check an existing dirty-file hold FIRST before locked/preflight states (L8).
    if let existingHold = try? runtime.signOutCoordinator.pendingDirtyHold() {
      signOutFlowState = .dirtyHoldPending(existingHold)
      return
    }
    if isLocked {
      signOutFlowState = .lockedAccountConfirm
      return
    }
    let preflight = await runtime.signOutCoordinator.preflightSignOut()
    if preflight.hasBlockingWork {
      signOutFlowState = .preflightBlocked(preflight)
    } else {
      signOutFlowState = .confirmCleanSignOut
    }
  }

  public func dismissSignOutFlow() {
    if case .dirtyHoldPending = signOutFlowState {
      return
    }
    signOutFlowState = .idle
    signOutError = nil
  }

  public func requestSignInFromLockedSignOutSheet() {
    pendingSignInAfterSignOutDismiss = true
    signOutFlowState = .idle
    signOutError = nil
  }

  public func handleSignOutSheetDismissed() {
    if pendingSignInAfterSignOutDismiss {
      pendingSignInAfterSignOutDismiss = false
      presentSignInSheet()
    }
  }

  public func signOutWaitToSync() async {
    signOutFlowState = .idle
    signOutError = nil
    if isPaused {
      await runBusy("resume_and_sync") {
        _ = try await self.runtime.controlPlane.resume(by: .app)
        _ = try await self.runtime.controlPlane.syncNow(path: nil, waitForStabilization: false)
        self.setNotice(.ok, "Sync resumed and triggered.")
        await self.refreshStatusAndCache()
      }
    } else {
      await syncNow()
    }
  }

  public func confirmCleanSignOut() async {
    await runBusy("sign_out") {
      do {
        // Keep `bypassPreflight: false` so mutations arriving after opening the sheet are caught (M2).
        let result = try await self.runtime.signOutCoordinator.signOut(
          mode: .interactive(bypassPreflight: false)
        )
        await self.handleSignOutResult(result)
      } catch {
        self.reconcileSignOutError(error)
      }
    }
  }

  public func signOutExportAndContinue() async {
    guard let pickedFolderURL = await runtime.filePanelPresenter.pickSignOutExportDirectory() else {
      return
    }
    if let mountURL = await resolveMountpointURL(),
       DriveMountpointPathValidator.relativePath(of: pickedFolderURL, insideMountpoint: mountURL, allowRoot: true) != nil {
      signOutError = "Choose an export folder outside Outpost Drive."
      return
    }
    signOutError = nil

    await runBusy("sign_out_export") {
      // Hold security scope on the user-picked directory AND always pass a fresh child folder
      // INSIDE `pickedFolderURL` so `DriveSignOutCoordinator` never attempts to create a sibling
      // directory outside the sandbox-granted directory when `pickedFolderURL` is non-empty (H1).
      let startedScope = self.runtime.securityAccessor.startAccessing(pickedFolderURL)
      defer {
        if startedScope {
          self.runtime.securityAccessor.stopAccessing(pickedFolderURL)
        }
      }

      let exportChildURL = Self.makeSandboxSafeExportChildURL(
        inside: pickedFolderURL,
        now: self.runtime.currentNow
      )

      do {
        if case .lockedAccountConfirm = self.signOutFlowState {
          try self.exportLockedPreservedFiles(to: exportChildURL)
          try await self.runtime.revocationCoordinator.discardLockedAccount()
          self.signOutFlowState = .idle
          await self.runtime.stopLiveServicesAfterSignOut()
          self.setNotice(
            .ok,
            "Exported preserved files to \(OutpostDriveFormatting.shortDisplayPath(exportChildURL.path)) and signed out."
          )
          await self.refreshAll()
          return
        }

        let result: DriveSignOutResult
        if case .dirtyHoldPending = self.signOutFlowState {
          result = try await self.runtime.signOutCoordinator.completeDirtyHold(
            decision: .export(destinationDirectoryURL: exportChildURL)
          )
        } else {
          result = try await self.runtime.signOutCoordinator.signOut(
            mode: .exportAndSignOut(destinationDirectoryURL: exportChildURL)
          )
        }
        await self.handleSignOutResult(result)
      } catch {
        self.reconcileSignOutError(error)
      }
    }
  }

  public func signOutDiscardAndContinue() async {
    signOutError = nil
    await runBusy("sign_out_discard") {
      do {
        if case .lockedAccountConfirm = self.signOutFlowState {
          try await self.runtime.revocationCoordinator.discardLockedAccount()
          self.signOutFlowState = .idle
          await self.runtime.stopLiveServicesAfterSignOut()
          self.setNotice(.ok, "Discarded locked account data and signed out.")
          await self.refreshAll()
          return
        }

        let result: DriveSignOutResult
        if case .dirtyHoldPending = self.signOutFlowState {
          result = try await self.runtime.signOutCoordinator.completeDirtyHold(decision: .discard)
        } else {
          result = try await self.runtime.signOutCoordinator.signOut(mode: .discard)
        }
        await self.handleSignOutResult(result)
      } catch {
        self.reconcileSignOutError(error)
      }
    }
  }

  public func cancelSignOutDirtyHoldAndReconnect() async {
    signOutError = nil
    await runBusy("sign_out_cancel_hold") {
      do {
        try await self.runtime.signOutCoordinator.cancelDirtyHoldAndReconnect()
        self.signOutFlowState = .idle
        let banner = await self.runtime.attemptRestorePreservedDirtyFiles()
        self.preservedDirtyBanner = banner
        if let banner, !banner.isPending, banner.restoredCount > 0 {
          self.setNotice(.ok, "Sign out cancelled; \(banner.message)")
        } else if let banner, banner.isPending {
          self.setNotice(.warn, "Sign out cancelled; \(banner.message)")
        } else {
          self.setNotice(.info, "Sign out cancelled; Outpost Drive reconnected.")
        }
        await self.refreshAll()
      } catch {
        self.signOutError = error.localizedDescription
      }
    }
  }

  private func reconcileSignOutError(_ error: Error) {
    signOutError = error.localizedDescription
    // If the domain was already detached and a dirty hold persisted before the error (M1),
    // switch immediately to `.dirtyHoldPending` so the user gets Cancel & Reconnect / Export.
    if let hold = try? runtime.signOutCoordinator.pendingDirtyHold() {
      signOutFlowState = .dirtyHoldPending(hold)
    }
  }

  private func exportLockedPreservedFiles(to exportChildURL: URL) throws {
    guard let lock = runtime.controlStateStore.load()?.lockState else { return }
    let filter = PreservedDirtyDataFilter(
      layout: runtime.layout,
      securityAccessor: runtime.securityAccessor
    )
    guard let listed = try filter.listStagedRelativePaths(
      atPath: lock.preservedDirtyPath,
      bookmarkBase64: lock.preservedDirtyBookmarkBase64
    ), !listed.relativePaths.isEmpty else {
      return
    }
    let fm = FileManager.default
    try fm.createDirectory(at: exportChildURL, withIntermediateDirectories: true)
    let started = runtime.securityAccessor.startAccessing(listed.resolvedURL)
    defer {
      if started { runtime.securityAccessor.stopAccessing(listed.resolvedURL) }
    }
    for relPath in listed.relativePaths {
      let src = listed.resolvedURL.appendingPathComponent(relPath, isDirectory: false)
      let dst = exportChildURL.appendingPathComponent(relPath, isDirectory: false)
      try fm.createDirectory(at: dst.deletingLastPathComponent(), withIntermediateDirectories: true)
      if fm.fileExists(atPath: dst.path) {
        try fm.removeItem(at: dst)
      }
      try fm.copyItem(at: src, to: dst)
    }
  }

  private static func makeSandboxSafeExportChildURL(inside parentURL: URL, now: Date) -> URL {
    let ts = OutpostISO8601.format(now)
      .replacingOccurrences(of: ":", with: "-")
      .replacingOccurrences(of: ".", with: "-")
    let baseName = "Outpost Drive Unsaved Backup \(ts)"
    let candidate = parentURL.appendingPathComponent(baseName, isDirectory: true)
    if !FileManager.default.fileExists(atPath: candidate.path) {
      return candidate
    }
    let suffix = UUID().uuidString.lowercased().prefix(6)
    return parentURL.appendingPathComponent("\(baseName)-\(suffix)", isDirectory: true)
  }

  private func handleSignOutResult(_ result: DriveSignOutResult) async {
    switch result {
    case .blockedPendingWork(let preflight):
      signOutFlowState = .preflightBlocked(preflight)
    case .dirtyFilesRequireDecision(let hold):
      signOutFlowState = .dirtyHoldPending(hold)
    case .completed(let exportedURL, _):
      signOutFlowState = .idle
      await runtime.stopLiveServicesAfterSignOut()
      if let exportedURL {
        setNotice(.ok, "Exported unsaved copies to \(OutpostDriveFormatting.shortDisplayPath(exportedURL.path)) and signed out.")
      } else {
        setNotice(.ok, "Signed out of Outpost Drive.")
      }
      await refreshAll()
    }
  }

  // MARK: - Helpers

  public func setNotice(_ tone: UINoticeTone, _ message: String) {
    notice = UINotice(tone: tone, message: message)
  }

  public func clearNotice() {
    notice = nil
  }

  private func resolveMountpointURL() async -> URL? {
    if let live = try? await runtime.domainController.mountpointURL() {
      return live
    }
    if let path = statusSnapshot?.mountpoint, !path.isEmpty {
      return URL(fileURLWithPath: path, isDirectory: true)
    }
    return nil
  }

  private func runBusy(_ action: String, _ work: () async throws -> Void) async {
    guard busyAction == nil else { return }
    busyAction = action
    defer { busyAction = nil }
    do {
      try await work()
    } catch {
      setNotice(.err, error.localizedDescription)
    }
  }
}
