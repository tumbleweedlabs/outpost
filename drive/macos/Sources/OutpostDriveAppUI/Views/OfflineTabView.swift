import OutpostDriveMacCore
import SwiftUI

struct OfflineTabView: View {
  @Environment(\.colorScheme) private var colorScheme
  let viewModel: OfflineManagerViewModel

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    let materializedBytes = viewModel.cacheSnapshot?.materializedBytes ?? viewModel.statusSnapshot?.materializedBytes ?? 0
    let offlineBytes = viewModel.cacheSnapshot?.availableOfflineBytes ?? viewModel.statusSnapshot?.availableOfflineBytes ?? 0
    let autoCachedBytes = viewModel.cacheSnapshot?.autoCachedBytes ?? max(0, materializedBytes - offlineBytes)
    let offlineItemCount = viewModel.cacheSnapshot?.availableOfflineItemCount ?? 0
    let autoItemCount = viewModel.cacheSnapshot?.autoCachedItemCount ?? 0
    let offlineFraction: Double = materializedBytes > 0
      ? min(1.0, max(0.0, Double(offlineBytes) / Double(materializedBytes)))
      : 0.0

    VStack(alignment: .leading, spacing: 10) {
      if let err = viewModel.offlineError {
        GraphiteBanner(tone: .err, title: "Could not load \(OutpostDriveVocabulary.availableOffline) state", detail: err) {
          Button("Retry") {
            Task { await viewModel.refreshOfflineTab() }
          }
          .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
        }
      }

      // OS-truth storage breakdown card
      GraphiteCard {
        HStack {
          GraphiteSectionHeading(title: "Storage Breakdown")
          Spacer()
          Text("\(OutpostDriveFormatting.formatBytes(materializedBytes)) on disk")
            .font(.system(size: 11.5))
            .monospacedDigit()
            .foregroundStyle(palette.textMuted.swiftUIColor)
        }

        HStack(spacing: 12) {
          GraphiteKeyValueCell(
            label: OutpostDriveVocabulary.availableOffline,
            value: "\(OutpostDriveFormatting.formatBytes(offlineBytes)) (\(offlineItemCount) file\(offlineItemCount == 1 ? "" : "s"))"
          )
          GraphiteKeyValueCell(
            label: "Auto-cached",
            value: "\(OutpostDriveFormatting.formatBytes(autoCachedBytes)) (\(autoItemCount) file\(autoItemCount == 1 ? "" : "s"))"
          )
        }

        GeometryReader { geo in
          ZStack(alignment: .leading) {
            Capsule()
              .fill(palette.bgSubtle.swiftUIColor)
              .frame(height: 6)
            if materializedBytes > 0 {
              Capsule()
                .fill(palette.accent.swiftUIColor)
                .frame(width: max(4, geo.size.width * offlineFraction), height: 6)
            }
          }
        }
        .frame(height: 6)

        Text("Global \(OutpostDriveVocabulary.freeUpSpace) clears disposable auto-cached files only; \(OutpostDriveVocabulary.availableOffline) items stay downloaded.")
          .font(.system(size: 11))
          .foregroundStyle(palette.textMuted.swiftUIColor)
          .fixedSize(horizontal: false, vertical: true)

        HStack(spacing: 8) {
          Button("Add folder…") {
            Task { await viewModel.addAvailableOfflineFolder() }
          }
          .buttonStyle(GraphiteButtonStyle(.primary))
          .disabled(viewModel.busyAction != nil || !viewModel.isSignedIn || viewModel.isLocked)

          Button(OutpostDriveVocabulary.freeUpSpace) {
            Task { await viewModel.freeUpSpaceAll() }
          }
          .buttonStyle(GraphiteButtonStyle(.secondary))
          .disabled(viewModel.busyAction != nil || !viewModel.isSignedIn || viewModel.isLocked)
          .help("Evict disposable auto-cached files while preserving Available Offline items")
        }
      }

      // Available Offline marks list
      GraphiteCard {
        HStack {
          GraphiteSectionHeading(title: OutpostDriveVocabulary.availableOffline)
          Spacer()
          GraphiteBadge(text: "\(viewModel.availableOfflineMarks.count)", tone: .neutral)
        }

        if viewModel.availableOfflineMarks.isEmpty {
          Text("No folders or files are marked \(OutpostDriveVocabulary.availableOffline) yet. Click \"Add folder…\" to choose one inside Outpost Drive.")
            .font(.system(size: 12))
            .foregroundStyle(palette.textSecondary.swiftUIColor)
            .fixedSize(horizontal: false, vertical: true)
        } else {
          VStack(spacing: 0) {
            ForEach(Array(viewModel.availableOfflineMarks.enumerated()), id: \.element.itemId) { idx, mark in
              if idx > 0 {
                Divider().overlay(palette.borderHairline.swiftUIColor)
              }
              HStack(alignment: .center, spacing: 8) {
                Image(systemName: mark.itemKind == .folder ? "folder.fill" : "doc.fill")
                  .font(.system(size: 12))
                  .foregroundStyle(palette.accentText.swiftUIColor)
                VStack(alignment: .leading, spacing: 2) {
                  Text(mark.relativePath.isEmpty ? mark.itemName : mark.relativePath)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(palette.textPrimary.swiftUIColor)
                    .lineLimit(1)
                    .truncationMode(.middle)
                  Text(mark.itemKind == .folder ? "Folder · \(OutpostDriveVocabulary.availableOffline)" : "File · \(OutpostDriveVocabulary.availableOffline)")
                    .font(.system(size: 11))
                    .foregroundStyle(palette.textMuted.swiftUIColor)
                }
                Spacer(minLength: 6)
                Button(OutpostDriveVocabulary.freeUpSpace) {
                  Task { await viewModel.freeUpSpace(itemId: mark.itemId) }
                }
                .buttonStyle(GraphiteButtonStyle(.ghost, compact: true))
                .disabled(viewModel.busyAction != nil)
              }
              .padding(.vertical, 6)
            }
          }
        }
      }
    }
  }
}
