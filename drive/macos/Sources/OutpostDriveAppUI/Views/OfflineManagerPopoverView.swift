import AppKit
import OutpostDriveMacCore
import SwiftUI

/// Root 5-tab Offline Manager popover view rendered in Outpost Graphite Light & Dark tokens.
/// Lazily created when the menu-bar popover opens and released on dismiss (`popoverDidClose`).
public struct OfflineManagerPopoverView: View {
  @Environment(\.colorScheme) private var colorScheme
  @Bindable public var viewModel: OfflineManagerViewModel
  public let onQuitRequested: () -> Void

  public init(
    viewModel: OfflineManagerViewModel,
    onQuitRequested: @escaping () -> Void = { NSApplication.shared.terminate(nil) }
  ) {
    self.viewModel = viewModel
    self.onQuitRequested = onQuitRequested
  }

  public var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)

    VStack(spacing: 0) {
      // Top calm header bar
      HStack(spacing: 8) {
        Image(systemName: viewModel.menuBarPresentation.symbolName)
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(headerIconColor(palette))

        Text(OutpostDriveVocabulary.appName)
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(palette.textPrimary.swiftUIColor)

        Spacer()

        Button {
          Task { await viewModel.refreshAll() }
        } label: {
          Image(systemName: "arrow.clockwise")
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(palette.textSecondary.swiftUIColor)
            .frame(width: 24, height: 24)
        }
        .buttonStyle(.plain)
        .help("Refresh")
        .disabled(viewModel.busyAction != nil)

        Menu {
          Button("Open in Finder") {
            Task { await viewModel.openInFinder() }
          }
          .disabled(!viewModel.isSignedIn || viewModel.isLocked)

          Divider()

          Button("Quit Outpost Drive", action: onQuitRequested)
        } label: {
          Image(systemName: "ellipsis.circle")
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(palette.textSecondary.swiftUIColor)
            .frame(width: 24, height: 24)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .frame(width: 24, height: 24)
      }
      .padding(.horizontal, 14)
      .padding(.top, 11)
      .padding(.bottom, 8)
      .background(palette.bgChrome.swiftUIColor)

      // 5-tab bar matching Wave 1 UI contract (intrinsic widths so no label truncates)
      HStack(spacing: 4) {
        tabButton(.status, label: "Status", badgeCount: 0, palette: palette)
        tabButton(.offline, label: "Offline", badgeCount: 0, palette: palette)
        tabButton(.conflicts, label: "Conflicts", badgeCount: viewModel.totalIssuesCount, palette: palette)
        tabButton(.shares, label: "Share Links", badgeCount: 0, palette: palette)
        tabButton(.preferences, label: "Preferences", badgeCount: 0, palette: palette)
      }
      .padding(.horizontal, 10)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(palette.bgChrome.swiftUIColor)
      .overlay(alignment: .bottom) {
        Rectangle()
          .fill(palette.borderHairline.swiftUIColor)
          .frame(height: 1)
      }

      // Main scrollable tab content
      ScrollView {
        Group {
          switch viewModel.selectedTab {
          case .status:
            StatusTabView(viewModel: viewModel)
          case .offline:
            OfflineTabView(viewModel: viewModel)
          case .conflicts:
            ConflictsTabView(viewModel: viewModel)
          case .shares:
            ShareLinksTabView(viewModel: viewModel)
          case .preferences:
            PreferencesTabView(viewModel: viewModel)
          }
        }
        .padding(12)
      }
      .background(palette.bgChrome.swiftUIColor)

      // Transient inline toast / notice bar
      if let notice = viewModel.notice {
        noticeToast(notice, palette: palette)
          .padding(.horizontal, 12)
          .padding(.bottom, 10)
          .padding(.top, 4)
          .background(palette.bgChrome.swiftUIColor)
      }
    }
    .frame(width: 448, height: 580)
    .background(palette.bgChrome.swiftUIColor)
    .task {
      await viewModel.refreshAll()
    }
    .sheet(isPresented: $viewModel.isSignInSheetPresented) {
      BrowserSignInSheet(viewModel: viewModel)
    }
    .sheet(isPresented: $viewModel.isCreateShareSheetPresented) {
      CreateShareLinkSheet(viewModel: viewModel)
    }
    .sheet(item: $viewModel.sharePendingRevoke) { target in
      RevokeShareLinkSheet(link: target.link, viewModel: viewModel)
    }
    .sheet(item: $viewModel.pendingConflictConfirmation) { confirmation in
      ConflictConfirmationSheet(confirmation: confirmation, viewModel: viewModel)
    }
    .sheet(
      isPresented: Binding(
        get: { viewModel.signOutFlowState != .idle },
        set: { presented in
          if !presented { viewModel.dismissSignOutFlow() }
        }
      ),
      onDismiss: {
        viewModel.handleSignOutSheetDismissed()
      }
    ) {
      SignOutFlowSheet(viewModel: viewModel)
    }
  }

  private func tabButton(
    _ tab: OpenUITab,
    label: String,
    badgeCount: Int,
    palette: OutpostGraphitePalette
  ) -> some View {
    let selected = viewModel.selectedTab == tab
    return Button {
      Task { await viewModel.selectTab(tab) }
    } label: {
      VStack(spacing: 0) {
        HStack(spacing: 4) {
          Text(label)
            .font(.system(size: 11.5, weight: selected ? .semibold : .medium))
            .foregroundStyle(selected ? palette.accentText.swiftUIColor : palette.textSecondary.swiftUIColor)
            .fixedSize(horizontal: true, vertical: false)
          if badgeCount > 0 {
            Text("\(badgeCount)")
              .font(.system(size: 10, weight: .semibold))
              .monospacedDigit()
              .foregroundStyle(palette.statusWarn.swiftUIColor)
              .padding(.horizontal, 5)
              .padding(.vertical, 1)
              .background(palette.statusWarnSoft.swiftUIColor)
              .clipShape(Capsule())
          }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 7)

        Rectangle()
          .fill(selected ? palette.accent.swiftUIColor : Color.clear)
          .frame(height: 2)
          .padding(.horizontal, 4)
      }
      .fixedSize(horizontal: true, vertical: false)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }

  private func noticeToast(_ notice: UINotice, palette: OutpostGraphitePalette) -> some View {
    let (bg, fg): (Color, Color) = {
      switch notice.tone {
      case .ok: return (palette.statusOkSoft.swiftUIColor, palette.statusOk.swiftUIColor)
      case .info: return (palette.accentSoft.swiftUIColor, palette.accentText.swiftUIColor)
      case .warn: return (palette.statusWarnSoft.swiftUIColor, palette.statusWarn.swiftUIColor)
      case .err: return (palette.statusErrSoft.swiftUIColor, palette.statusErr.swiftUIColor)
      }
    }()

    return HStack(spacing: 8) {
      Text(notice.message)
        .font(.system(size: 11.5, weight: .medium))
        .foregroundStyle(fg)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 4)
      Button {
        viewModel.clearNotice()
      } label: {
        Image(systemName: "xmark")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(fg.opacity(0.8))
      }
      .buttonStyle(.plain)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(bg)
    .clipShape(RoundedRectangle(cornerRadius: OutpostDriveRadius.md, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: OutpostDriveRadius.md, style: .continuous)
        .strokeBorder(fg.opacity(0.25), lineWidth: 1)
    )
  }

  private func headerIconColor(_ palette: OutpostGraphitePalette) -> Color {
    switch viewModel.menuBarPresentation.iconState {
    case .synced: return palette.statusOk.swiftUIColor
    case .syncing: return palette.accentText.swiftUIColor
    case .conflict, .locked: return palette.statusErr.swiftUIColor
    case .offline, .paused: return palette.statusWarn.swiftUIColor
    case .signedOut: return palette.textSecondary.swiftUIColor
    }
  }
}

/// Helper factory for `OutpostDriveApp` to build the `NSHostingController` lazily on popover open.
@MainActor
public enum OfflineManagerPopoverFactory {
  public static func makeHostingController(
    viewModel: OfflineManagerViewModel,
    onQuitRequested: @escaping () -> Void = { NSApplication.shared.terminate(nil) }
  ) -> NSHostingController<OfflineManagerPopoverView> {
    let root = OfflineManagerPopoverView(
      viewModel: viewModel,
      onQuitRequested: onQuitRequested
    )
    let hosting = NSHostingController(rootView: root)
    hosting.preferredContentSize = LazyPopoverController.defaultContentSize
    return hosting
  }
}
