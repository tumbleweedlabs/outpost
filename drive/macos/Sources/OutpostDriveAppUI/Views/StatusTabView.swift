import Darwin
import OutpostDriveMacCore
import SwiftUI

struct StatusTabView: View {
  @Environment(\.colorScheme) private var colorScheme
  let viewModel: OfflineManagerViewModel

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)

    VStack(alignment: .leading, spacing: 12) {
      // Compatibility notice (`426 app_too_old` or `update_soon`)
      if let compat = viewModel.compatibilityState, compat.status != .ok {
        GraphiteBanner(
          tone: compat.status == .appTooOld ? .err : .warn,
          title: compat.status == .appTooOld
            ? "Outpost Drive update required"
            : "Outpost Drive update recommended soon",
          detail: compat.message ?? (
            compat.status == .appTooOld
              ? "Your Outpost Instance requires a newer Outpost Drive protocol revision. Local files and credentials were not modified."
              : "A newer version of Outpost Drive will soon be required by your Outpost Instance."
          )
        ) {
          if let releaseURL = viewModel.updateStatus?.releaseUrl {
            Button("View release notes") {
              viewModel.openReleaseNotes(releaseURL)
            }
            .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
          }
        }
      }

      // Passive daily GitHub Releases update notice
      if let update = viewModel.updateStatus, update.state == .updateAvailable {
        GraphiteBanner(
          tone: .accent,
          title: update.noticeHeadline ?? "Outpost Drive v\(update.latestVersion ?? "") is available",
          detail: update.noticeDetail ?? "A newer release of Outpost Drive is ready to install."
        ) {
          if let url = update.releaseUrl {
            Button("View release notes") {
              viewModel.openReleaseNotes(url)
            }
            .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
          }
        }
      }

      // Preserved unsaved dirty files restored / pending mount notice
      if let restoreBanner = viewModel.preservedDirtyBanner {
        GraphiteBanner(
          tone: restoreBanner.isPending ? .warn : .ok,
          title: restoreBanner.isPending
            ? "Unsaved files waiting to restore"
            : "Unsaved files restored",
          detail: restoreBanner.message
        ) {
          HStack(spacing: 8) {
            if restoreBanner.isPending {
              Button("Restore now") {
                Task { await viewModel.retryRestorePreservedDirtyFiles() }
              }
              .buttonStyle(GraphiteButtonStyle(.primary, compact: true))
              .disabled(viewModel.busyAction != nil)

              if restoreBanner.preservedPath != nil {
                Button("Reveal folder") {
                  viewModel.revealPreservedDirtyFolder()
                }
                .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
              }
            } else {
              Button("Dismiss") {
                viewModel.dismissPreservedDirtyBanner()
              }
              .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
            }
          }
        }
      }

      // Locked account banner (unlock via browser or sign out/discard)
      if viewModel.isLocked {
        GraphiteBanner(
          tone: .err,
          title: "Outpost Drive is locked",
          detail: viewModel.lockReason
            ?? "Sign in again to unlock and resume syncing, or sign out to discard locked local edits."
        ) {
          HStack(spacing: 8) {
            Button("Sign in with browser") {
              viewModel.presentSignInSheet()
            }
            .buttonStyle(GraphiteButtonStyle(.primary, compact: true))

            Button("Sign out…") {
              Task { await viewModel.beginSignOutFlow() }
            }
            .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
          }
        }
      }

      // Signed-out onboarding card
      if !viewModel.isSignedIn && !viewModel.isLocked {
        GraphiteCard {
          VStack(alignment: .leading, spacing: 8) {
            Text("Sign in to your Outpost Instance")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(palette.textPrimary.swiftUIColor)
            Text("Connect your Outpost Drive to sync files in Finder and manage offline items here.")
              .font(.system(size: 11.5))
              .foregroundStyle(palette.textSecondary.swiftUIColor)
              .fixedSize(horizontal: false, vertical: true)
            Button("Sign in with browser") {
              viewModel.presentSignInSheet()
            }
            .buttonStyle(GraphiteButtonStyle(.primary, fullWidth: true))
          }
        }
      }

      // Finder domain registration error banner
      if let domainErr = viewModel.domainRegistrationError, !domainErr.isEmpty {
        GraphiteBanner(tone: .err, title: "Finder drive unavailable", detail: domainErr) {
          Button("Retry") {
            Task {
              await viewModel.runtime.ensureDomainRegisteredIfSignedIn()
              await viewModel.refreshAll()
            }
          }
          .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
        }
      }

      // Sync error banner (when non-locked error exists)
      if !viewModel.isLocked, let lastError = viewModel.statusSnapshot?.lastError, !lastError.isEmpty {
        GraphiteBanner(tone: .err, title: "Sync issue", detail: lastError) {
          if viewModel.isSignedIn && !viewModel.isPaused {
            Button("Retry sync") {
              Task { await viewModel.syncNow() }
            }
            .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
            .disabled(viewModel.busyAction != nil)
          }
        }
      }

      // Account & Mount — flat hairline-separated section matching Linux Omarchy panel
      if viewModel.isSignedIn {
        VStack(alignment: .leading, spacing: 8) {
          GraphiteSectionHeading(title: "Account & Mount")

          GraphiteDetailRow(
            label: "Instance",
            value: viewModel.instanceURL ?? "Not signed in",
            allowsWrap: true
          )

          GraphiteDetailRow(
            label: "Folder",
            value: compactHomePath(viewModel.mountpointDisplayPath)
          )

          GraphiteDetailRow(
            label: "Version",
            value: "v\(viewModel.appVersion)",
            monospaced: true
          )

          HStack(spacing: 8) {
            Button("Open in Finder") {
              Task { await viewModel.openInFinder() }
            }
            .buttonStyle(GraphiteButtonStyle(.secondary, fullWidth: true))
            .disabled(viewModel.isLocked)

            Button("Sync now") {
              Task { await viewModel.syncNow() }
            }
            .buttonStyle(GraphiteButtonStyle(.secondary, fullWidth: true))
            .disabled(viewModel.isLocked || viewModel.busyAction != nil || viewModel.isPaused)
          }
          .padding(.top, 2)
        }

        Divider().overlay(palette.borderHairline.swiftUIColor)

        // Sync Activity — matching Linux Omarchy panel counters + live macOS transfer progress
        VStack(alignment: .leading, spacing: 8) {
          GraphiteSectionHeading(title: "Sync Activity")

          if let cache = viewModel.cacheSnapshot {
            if cache.uploadProgress.isActive {
              TransferProgressRow(
                title: "Uploading \(cache.uploadProgress.activeFileCount) file\(cache.uploadProgress.activeFileCount == 1 ? "" : "s")",
                progress: cache.uploadProgress
              )
            }
            if cache.downloadProgress.isActive {
              TransferProgressRow(
                title: "Downloading \(cache.downloadProgress.activeFileCount) file\(cache.downloadProgress.activeFileCount == 1 ? "" : "s")",
                progress: cache.downloadProgress
              )
            }
          }

          GraphiteDetailRow(
            label: "Active transfers",
            value: activeTransfersLabel
          )

          GraphiteDetailRow(
            label: OutpostDriveVocabulary.pendingChanges,
            value: pendingChangesLabel
          )

          HStack(alignment: .center, spacing: 8) {
            GraphiteDetailRow(
              label: issuesRowLabel,
              value: issuesCountLabel,
              valueColor: viewModel.totalIssuesCount > 0 ? palette.statusErr.swiftUIColor : nil,
              boldValue: viewModel.totalIssuesCount > 0
            )
            if viewModel.totalIssuesCount > 0 {
              Button("Resolve") {
                Task { await viewModel.selectTab(.conflicts) }
              }
              .buttonStyle(GraphiteButtonStyle(.primary, compact: true))
            }
          }
        }

        Divider().overlay(palette.borderHairline.swiftUIColor)

        Button("Sign out") {
          Task { await viewModel.beginSignOutFlow() }
        }
        .buttonStyle(GraphiteButtonStyle(.secondary, fullWidth: true))
        .disabled(viewModel.busyAction != nil)
      }
    }
  }

  private var activeTransfersCount: Int {
    if let cache = viewModel.cacheSnapshot {
      let liveCount =
        (cache.uploadProgress.isActive ? max(1, cache.uploadProgress.activeFileCount) : 0) +
        (cache.downloadProgress.isActive ? max(1, cache.downloadProgress.activeFileCount) : 0)
      if liveCount > 0 { return liveCount }
    }
    let transfers = viewModel.statusSnapshot?.transfers
    return (transfers?.activeUploads ?? 0) + (transfers?.activeDownloads ?? 0)
  }

  private var activeTransfersLabel: String {
    let count = activeTransfersCount
    return count == 1 ? "1 active transfer" : "\(count) active transfers"
  }

  private var pendingChangesLabel: String {
    let count = viewModel.statusSnapshot?.pendingChangesCount ?? 0
    let capped = viewModel.cacheSnapshot?.pendingItemsMaximumSizeReached ?? false
    if capped { return "\(count)+ \(OutpostDriveVocabulary.pendingChanges)" }
    return count == 1 ? "1 Pending Change" : "\(count) \(OutpostDriveVocabulary.pendingChanges)"
  }

  private var issuesRowLabel: String {
    viewModel.trashHoldCount > 0 ? "Needs Decision" : "Sync Conflicts"
  }

  private var issuesCountLabel: String {
    let conflicts = viewModel.syncConflictCount
    let holds = viewModel.trashHoldCount
    if holds == 0 {
      return conflicts == 1 ? "1 Sync Conflict" : "\(conflicts) Sync Conflicts"
    }
    if conflicts == 0 {
      return holds == 1 ? "1 Trash hold" : "\(holds) Trash holds"
    }
    let total = conflicts + holds
    return total == 1 ? "1 item needs decision" : "\(total) items need decision"
  }

  private func compactHomePath(_ path: String) -> String {
    let realHome: String? = {
      guard let pw = getpwuid(getuid()), let dir = pw.pointee.pw_dir else { return nil }
      return String(cString: dir)
    }()
    for prefix in [realHome, NSHomeDirectory()].compactMap({ $0 }) where !prefix.isEmpty {
      if path == prefix { return "~" }
      if path.hasPrefix(prefix + "/") {
        return "~" + path.dropFirst(prefix.count)
      }
    }
    return path
  }
}

private struct TransferProgressRow: View {
  @Environment(\.colorScheme) private var colorScheme
  let title: String
  let progress: DriveTransferDirectionProgress

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    VStack(alignment: .leading, spacing: 4) {
      HStack {
        Text(title)
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(palette.textPrimary.swiftUIColor)
        Spacer()
        if progress.totalBytes > 0 {
          Text("\(OutpostDriveFormatting.formatBytes(progress.completedBytes)) / \(OutpostDriveFormatting.formatBytes(progress.totalBytes))")
            .font(.system(size: 11))
            .monospacedDigit()
            .foregroundStyle(palette.textMuted.swiftUIColor)
        }
      }
      ProgressView(value: progress.fractionCompleted, total: 1.0)
        .progressViewStyle(.linear)
        .tint(palette.accent.swiftUIColor)
    }
    .padding(.vertical, 2)
  }
}
