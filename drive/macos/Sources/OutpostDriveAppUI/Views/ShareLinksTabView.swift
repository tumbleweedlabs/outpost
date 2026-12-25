import OutpostDriveMacCore
import SwiftUI

struct ShareLinksTabView: View {
  @Environment(\.colorScheme) private var colorScheme
  let viewModel: OfflineManagerViewModel

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)

    VStack(alignment: .leading, spacing: 10) {
      // Header bar: Active / Archived filter + New Share Link button
      GraphiteCard {
        HStack(spacing: 8) {
          HStack(spacing: 2) {
            lifecyclePill("Active", lifecycle: .current, palette: palette)
            lifecyclePill("Archived", lifecycle: .archived, palette: palette)
          }
          .padding(2)
          .background(palette.bgSubtle.swiftUIColor)
          .clipShape(RoundedRectangle(cornerRadius: OutpostDriveRadius.md, style: .continuous))
          .overlay(
            RoundedRectangle(cornerRadius: OutpostDriveRadius.md, style: .continuous)
              .strokeBorder(palette.borderHairline.swiftUIColor, lineWidth: 1)
          )

          Spacer()

          Button("New \(OutpostDriveVocabulary.shareLink)") {
            viewModel.presentCreateShareSheet()
          }
          .buttonStyle(GraphiteButtonStyle(.primary, compact: true))
          .disabled(viewModel.busyAction != nil || !viewModel.isSignedIn || viewModel.isLocked)
        }
      }

      if let err = viewModel.sharesError {
        GraphiteBanner(tone: .err, title: "Could not load Share Links", detail: err) {
          Button("Retry") {
            Task { await viewModel.refreshShares() }
          }
          .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
        }
      }

      if viewModel.sharesLoading && !viewModel.sharesLoaded {
        GraphiteCard {
          HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text("Loading Share Links…")
              .font(.system(size: 12))
              .foregroundStyle(palette.textSecondary.swiftUIColor)
          }
        }
      } else if viewModel.shares.isEmpty {
        if viewModel.sharesError == nil {
          GraphiteCard {
            Text(
              viewModel.shareLifecycle == .current
                ? "No active Share Links. Click \"New \(OutpostDriveVocabulary.shareLink)\" to share a file or folder from Outpost Drive."
                : "No archived Share Links."
            )
            .font(.system(size: 12))
            .foregroundStyle(palette.textSecondary.swiftUIColor)
            .fixedSize(horizontal: false, vertical: true)
          }
        }
      } else {
        GraphiteCard {
          VStack(spacing: 0) {
            ForEach(Array(viewModel.shares.enumerated()), id: \.element.id) { idx, link in
              if idx > 0 {
                Divider().overlay(palette.borderHairline.swiftUIColor)
              }
              ShareLinkRowView(
                link: link,
                canCopyURL: viewModel.runtime.shareLinkService.copyableURL(for: link) != nil,
                isBusy: viewModel.busyAction != nil,
                onCopy: { viewModel.copyShareLink(link) },
                onRevoke: { viewModel.requestRevokeShareLink(link) }
              )
              .padding(.vertical, 7)
            }
          }
        }
      }
    }
  }

  private func lifecyclePill(
    _ title: String,
    lifecycle: DriveShareLinkLifecycle,
    palette: OutpostGraphitePalette
  ) -> some View {
    let selected = viewModel.shareLifecycle == lifecycle
    return Button(title) {
      Task { await viewModel.setShareLifecycle(lifecycle) }
    }
    .buttonStyle(.plain)
    .font(.system(size: 11.5, weight: .medium))
    .foregroundStyle(selected ? palette.textPrimary.swiftUIColor : palette.textSecondary.swiftUIColor)
    .padding(.horizontal, 10)
    .padding(.vertical, 4)
    .background(selected ? palette.bgElevated.swiftUIColor : Color.clear)
    .clipShape(RoundedRectangle(cornerRadius: OutpostDriveRadius.sm, style: .continuous))
  }
}

private struct ShareLinkRowView: View {
  @Environment(\.colorScheme) private var colorScheme
  let link: DriveShareLink
  let canCopyURL: Bool
  let isBusy: Bool
  let onCopy: () -> Void
  let onRevoke: () -> Void

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    let metaBits: [String] = [
      link.label.isEmpty ? nil : link.label,
      link.passwordProtected ? "Password protected" : nil,
      link.expiresAt.map { "Expires \(OutpostDriveFormatting.formatTimestamp($0))" } ?? "No expiration",
      "\(link.viewCount) view\(link.viewCount == 1 ? "" : "s")",
    ].compactMap { $0 }

    VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .center, spacing: 8) {
        VStack(alignment: .leading, spacing: 2) {
          Text(link.itemName ?? link.itemPath ?? link.itemId)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(palette.textPrimary.swiftUIColor)
            .lineLimit(1)
            .truncationMode(.middle)
          Text(metaBits.joined(separator: " · "))
            .font(.system(size: 11))
            .foregroundStyle(palette.textMuted.swiftUIColor)
            .lineLimit(2)
        }
        Spacer(minLength: 6)
        GraphiteBadge(
          text: link.status.rawValue,
          tone: link.status == .active ? .ok : .neutral
        )
      }

      HStack(spacing: 6) {
        Button("Copy link", action: onCopy)
          .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
          .disabled(isBusy || !canCopyURL)

        if link.status.isCurrent {
          Button("Revoke", action: onRevoke)
            .buttonStyle(GraphiteButtonStyle(.dangerGhost, compact: true))
            .disabled(isBusy)
        }
      }
    }
  }
}
