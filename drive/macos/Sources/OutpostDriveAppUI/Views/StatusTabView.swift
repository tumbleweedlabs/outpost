import OutpostDriveMacCore
import SwiftUI

struct StatusTabView: View {
  @Environment(\.colorScheme) private var colorScheme
  let viewModel: OfflineManagerViewModel

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)

    VStack(alignment: .leading, spacing: 10) {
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

      // Finder domain registration error banner (H3)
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
        GraphiteBanner(tone: .err, title: "Sync issue", detail: lastError)
      }

      // Primary status & transfer card
      GraphiteCard {
        HStack(alignment: .center, spacing: 8) {
          VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
              GraphiteBadge(
                text: OutpostDriveFormatting.connectionStateLabel(viewModel.statusSnapshot?.connectionState ?? .signedOut),
                tone: statusBadgeTone(viewModel.statusSnapshot?.connectionState ?? .signedOut)
              )
              if viewModel.isSignedIn && !viewModel.isLocked {
                Text(viewModel.statusSnapshot?.sseConnected == true ? "Live" : "Polling")
                  .font(.system(size: 11))
                  .foregroundStyle(palette.textMuted.swiftUIColor)
              }
            }
            Text(viewModel.isSignedIn ? viewModel.mountpointDisplayPath : "Not mounted")
              .font(.system(size: 11.5))
              .foregroundStyle(palette.textSecondary.swiftUIColor)
              .lineLimit(1)
              .truncationMode(.middle)
          }
          Spacer(minLength: 8)
          if viewModel.isSignedIn && !viewModel.isLocked {
            Button(viewModel.isPaused ? "Resume Sync" : "Pause Sync") {
              Task { await viewModel.togglePauseSync() }
            }
            .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
            .disabled(viewModel.busyAction != nil)
          } else if !viewModel.isLocked {
            Button("Sign in with browser") {
              viewModel.presentSignInSheet()
            }
            .buttonStyle(GraphiteButtonStyle(.primary, compact: true))
          }
        }

        // Live `globalProgress` transfers (upload / download)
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

        Divider().overlay(palette.borderHairline.swiftUIColor)

        // Metrics grid
        HStack(spacing: 12) {
          GraphiteKeyValueCell(
            label: OutpostDriveVocabulary.pendingChanges,
            value: pendingChangesLabel
          )
          GraphiteKeyValueCell(
            label: "Conflicts",
            value: "\(viewModel.totalIssuesCount)",
            valueColor: viewModel.totalIssuesCount > 0 ? palette.statusWarn.swiftUIColor : nil
          )
        }

        HStack(spacing: 12) {
          GraphiteKeyValueCell(
            label: "Instance",
            value: viewModel.instanceURL ?? "Not signed in"
          )
          GraphiteKeyValueCell(
            label: "Version",
            value: "v\(viewModel.appVersion)",
            monospaced: true
          )
        }

        // Quick action row
        HStack(spacing: 8) {
          Button("Open in Finder") {
            Task { await viewModel.openInFinder() }
          }
          .buttonStyle(GraphiteButtonStyle(.secondary))
          .disabled(!viewModel.isSignedIn || viewModel.isLocked)

          if viewModel.isSignedIn && !viewModel.isLocked {
            Button("Sync Now") {
              Task { await viewModel.syncNow() }
            }
            .buttonStyle(GraphiteButtonStyle(.ghost))
            .disabled(viewModel.busyAction != nil || viewModel.isPaused)
          }
        }
      }

      // Unresolved conflicts / Trash-impact holds callout
      if viewModel.totalIssuesCount > 0 {
        GraphiteCard(attentionBorder: true) {
          HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
              Text(
                viewModel.totalIssuesCount == 1
                  ? "1 item needs your decision"
                  : "\(viewModel.totalIssuesCount) items need your decision"
              )
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(palette.textPrimary.swiftUIColor)
              Text("Your local copy stays live until you compare and choose.")
                .font(.system(size: 11.5))
                .foregroundStyle(palette.textSecondary.swiftUIColor)
            }
            Spacer(minLength: 8)
            Button("Resolve") {
              Task { await viewModel.selectTab(.conflicts) }
            }
            .buttonStyle(GraphiteButtonStyle(.primary, compact: true))
          }
        }
      }
    }
  }

  private var pendingChangesLabel: String {
    let count = viewModel.statusSnapshot?.pendingChangesCount ?? 0
    let capped = viewModel.cacheSnapshot?.pendingItemsMaximumSizeReached ?? false
    if count == 0 { return "None" }
    if capped { return "\(count)+ \(OutpostDriveVocabulary.pendingChanges)" }
    return count == 1 ? "1 Pending Change" : "\(count) \(OutpostDriveVocabulary.pendingChanges)"
  }

  private func statusBadgeTone(_ state: DriveConnectionState) -> BadgeTone {
    switch state {
    case .synced:
      return .ok
    case .syncing, .connecting:
      return .accent
    case .paused, .offline, .signedOut:
      return .warn
    case .conflict, .locked, .appTooOld, .error:
      return .err
    }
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
