import OutpostDriveMacCore
import SwiftUI

struct ConflictsTabView: View {
  @Environment(\.colorScheme) private var colorScheme
  let viewModel: OfflineManagerViewModel

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)

    VStack(alignment: .leading, spacing: 10) {
      if let err = viewModel.conflictsError {
        GraphiteBanner(tone: .err, title: "Could not load sync conflicts", detail: err) {
          Button("Retry") {
            viewModel.refreshConflicts()
          }
          .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
        }
      }

      if viewModel.conflicts.isEmpty {
        GraphiteCard {
          GraphiteSectionHeading(title: "No sync conflicts")
          Text("Everything in Outpost Drive is reconciled cleanly.")
            .font(.system(size: 12))
            .foregroundStyle(palette.textSecondary.swiftUIColor)
        }
      } else {
        // Bulk actions bar for standard sync conflicts
        if viewModel.syncConflictCount > 0 {
          GraphiteCard {
            HStack {
              Text(
                viewModel.syncConflictCount == 1
                  ? "1 unresolved \(OutpostDriveVocabulary.syncConflict)"
                  : "\(viewModel.syncConflictCount) unresolved sync conflicts"
              )
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(palette.textPrimary.swiftUIColor)
              Spacer()
              Text("Bulk actions")
                .font(.system(size: 11))
                .foregroundStyle(palette.textMuted.swiftUIColor)
            }
            HStack(spacing: 6) {
              Button("Keep mine (all)") {
                viewModel.requestBulkConflictResolution(.keepMine)
              }
              .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
              .disabled(viewModel.busyAction != nil)

              Button("Keep the server's (all)") {
                viewModel.requestBulkConflictResolution(.keepServer)
              }
              .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
              .disabled(viewModel.busyAction != nil)

              Button("Keep both (all)") {
                viewModel.requestBulkConflictResolution(.keepBoth)
              }
              .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
              .disabled(viewModel.busyAction != nil)
            }
          }
        }

        // Unified conflict + Share-Link Trash-impact hold cards
        ForEach(viewModel.conflicts, id: \.id) { item in
          switch item {
          case .syncConflict(let conflict):
            SyncConflictCard(
              conflict: conflict,
              isHighlighted: viewModel.highlightedItemId == conflict.conflictId || viewModel.highlightedItemId == conflict.itemId,
              isBusy: viewModel.busyAction != nil,
              onQuickLook: { side in viewModel.quickLookConflictVersion(conflict, version: side) },
              onOpen: { side in viewModel.openConflictVersion(conflict, version: side) },
              onResolve: { action in viewModel.requestConflictResolution(item: item, action: action) }
            )
          case .trashImpactHold(let hold):
            TrashImpactHoldCard(
              hold: hold,
              isHighlighted: viewModel.highlightedItemId == hold.holdId || viewModel.highlightedItemId == hold.itemId,
              isBusy: viewModel.busyAction != nil,
              onConfirmTrash: { viewModel.requestConflictResolution(item: item, action: .confirmTrashAndRevokeShares) },
              onKeepFile: { viewModel.requestConflictResolution(item: item, action: .keepFile) }
            )
          }
        }
      }
    }
  }
}

private struct SyncConflictCard: View {
  @Environment(\.colorScheme) private var colorScheme
  let conflict: DriveSyncConflictSummary
  let isHighlighted: Bool
  let isBusy: Bool
  let onQuickLook: (ConflictVersionSide) -> Void
  let onOpen: (ConflictVersionSide) -> Void
  let onResolve: (DriveUnifiedResolutionAction) -> Void

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    let serverAttribution = OutpostDriveFormatting.formatDeviceAttribution(
      deviceName: conflict.serverLastModifiedDeviceName,
      source: conflict.serverLastModifiedSource
    )

    GraphiteCard(attentionBorder: isHighlighted) {
      VStack(alignment: .leading, spacing: 3) {
        HStack {
          Text(conflict.itemPath ?? conflict.itemName)
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(palette.textPrimary.swiftUIColor)
            .lineLimit(1)
            .truncationMode(.middle)
          Spacer()
          GraphiteBadge(text: OutpostDriveVocabulary.syncConflict, tone: .warn)
        }
        Text(conflictKindDescription)
          .font(.system(size: 11))
          .foregroundStyle(palette.textMuted.swiftUIColor)
      }

      HStack(alignment: .top, spacing: 8) {
        // Local version box
        ConflictVersionBox(
          title: "Your version (live)",
          timestamp: OutpostDriveFormatting.formatTimestamp(conflict.localModifiedAt),
          sizeText: conflict.localByteSize.map { OutpostDriveFormatting.formatBytes($0) },
          attribution: conflict.localDeviceName ?? "This Mac",
          previewText: conflict.localTextPreview,
          canInspect: conflict.localFileURL != nil,
          isBusy: isBusy,
          onQuickLook: { onQuickLook(.local) },
          onOpen: { onOpen(.local) }
        )

        // Server version box
        ConflictVersionBox(
          title: "Server version",
          timestamp: OutpostDriveFormatting.formatTimestamp(conflict.serverModifiedAt),
          sizeText: conflict.serverByteSize.map { OutpostDriveFormatting.formatBytes($0) },
          attribution: serverAttribution,
          previewText: conflict.serverTextPreview,
          canInspect: conflict.serverFileURL != nil,
          isBusy: isBusy,
          onQuickLook: { onQuickLook(.server) },
          onOpen: { onOpen(.server) }
        )
      }

      HStack(spacing: 6) {
        if conflict.allowedActions.contains(.keepMine) {
          Button("Keep mine") { onResolve(.keepMine) }
            .buttonStyle(GraphiteButtonStyle(.primary, compact: true))
            .disabled(isBusy)
        }
        if conflict.allowedActions.contains(.keepServer) {
          Button("Keep the server's") { onResolve(.keepServer) }
            .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
            .disabled(isBusy)
        }
        if conflict.allowedActions.contains(.keepBoth) {
          Button("Keep both") { onResolve(.keepBoth) }
            .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
            .disabled(isBusy)
        }
      }
    }
  }

  private var conflictKindDescription: String {
    switch conflict.conflictKind {
    case .versionConflict:
      return "Modified on this Mac and on your Outpost server."
    case .editVsRemoteDelete:
      return "Edited locally while deleted on your Outpost server."
    case .nameCollision:
      return "An item with this name already exists on your Outpost server."
    case .moveConflict:
      return "Moved or renamed locally after changing on your Outpost server."
    case .trashConflict:
      return "Deleted locally after changing on your Outpost server."
    case .trashImpactHold:
      return "Deleting this item requires confirming active Share Link revocation."
    }
  }
}

private struct ConflictVersionBox: View {
  @Environment(\.colorScheme) private var colorScheme
  let title: String
  let timestamp: String
  let sizeText: String?
  let attribution: String
  let previewText: String?
  let canInspect: Bool
  let isBusy: Bool
  let onQuickLook: () -> Void
  let onOpen: () -> Void

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    VStack(alignment: .leading, spacing: 3) {
      Text(title)
        .font(.system(size: 11.5, weight: .semibold))
        .foregroundStyle(palette.textPrimary.swiftUIColor)
      Text(timestamp)
        .font(.system(size: 10.5))
        .monospacedDigit()
        .foregroundStyle(palette.textMuted.swiftUIColor)
      if let sizeText {
        Text(sizeText)
          .font(.system(size: 10.5))
          .monospacedDigit()
          .foregroundStyle(palette.textMuted.swiftUIColor)
      }
      Text(attribution)
        .font(.system(size: 10.5))
        .foregroundStyle(palette.textSecondary.swiftUIColor)
        .lineLimit(1)
        .truncationMode(.tail)
      if let previewText, !previewText.isEmpty {
        Text(previewText)
          .font(.system(size: 10, design: .monospaced))
          .foregroundStyle(palette.textSecondary.swiftUIColor)
          .lineLimit(2)
          .padding(4)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(palette.bgCode.swiftUIColor)
          .clipShape(RoundedRectangle(cornerRadius: OutpostDriveRadius.sm, style: .continuous))
      }
      HStack(spacing: 4) {
        Button("Quick Look", action: onQuickLook)
          .buttonStyle(GraphiteButtonStyle(.ghost, compact: true))
          .disabled(isBusy || !canInspect)
        Button("Open", action: onOpen)
          .buttonStyle(GraphiteButtonStyle(.ghost, compact: true))
          .disabled(isBusy || !canInspect)
      }
      .padding(.top, 2)
    }
    .padding(8)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(palette.bgSubtle.swiftUIColor)
    .clipShape(RoundedRectangle(cornerRadius: OutpostDriveRadius.md, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: OutpostDriveRadius.md, style: .continuous)
        .strokeBorder(palette.borderHairline.swiftUIColor, lineWidth: 1)
    )
  }
}

private struct TrashImpactHoldCard: View {
  @Environment(\.colorScheme) private var colorScheme
  let hold: TrashImpactHoldRecord
  let isHighlighted: Bool
  let isBusy: Bool
  let onConfirmTrash: () -> Void
  let onKeepFile: () -> Void

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    let sharePhrase = hold.affectedShareCount == 1
      ? "1 active \(OutpostDriveVocabulary.shareLink)"
      : "\(hold.affectedShareCount) active \(OutpostDriveVocabulary.shareLink)s"

    GraphiteCard(attentionBorder: true) {
      HStack(alignment: .center, spacing: 6) {
        Text(hold.itemPath ?? hold.itemName)
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(palette.textPrimary.swiftUIColor)
          .lineLimit(1)
          .truncationMode(.middle)
        Spacer()
        GraphiteBadge(text: "\(OutpostDriveVocabulary.shareLink) impact", tone: .warn)
      }

      Text("Moving this \(hold.itemKind == .folder ? "folder" : "file") to \(OutpostDriveVocabulary.trash) will revoke \(sharePhrase).")
        .font(.system(size: 11.5))
        .foregroundStyle(palette.textSecondary.swiftUIColor)
        .fixedSize(horizontal: false, vertical: true)

      if !hold.activeShareLinks.isEmpty {
        VStack(alignment: .leading, spacing: 2) {
          ForEach(hold.activeShareLinks.prefix(3), id: \.shareId) { link in
            Text("• \(link.label?.isEmpty == false ? link.label! : link.shareId)")
              .font(.system(size: 11))
              .foregroundStyle(palette.textMuted.swiftUIColor)
          }
        }
      }

      HStack(spacing: 6) {
        Button("Move to \(OutpostDriveVocabulary.trash) & revoke Share Links", action: onConfirmTrash)
          .buttonStyle(GraphiteButtonStyle(.danger, compact: true))
          .disabled(isBusy)

        Button("Keep file", action: onKeepFile)
          .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
          .disabled(isBusy)
      }
    }
  }
}
