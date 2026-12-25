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
      // Hero header matching Linux Omarchy Outpost Drive panel:
      // Outpost watchtower logo + wordmark + uppercase status subtitle + Pause/Resume switch.
      HStack(alignment: .center, spacing: 11) {
        OutpostWatchtowerLogo(
          iconState: viewModel.menuBarPresentation.iconState,
          size: 36
        )

        VStack(alignment: .leading, spacing: 2) {
          Text(OutpostDriveVocabulary.appName)
            .font(.system(size: 18, weight: .semibold))
            .foregroundStyle(palette.textPrimary.swiftUIColor)
            .lineLimit(1)

          Text(heroStatusSubtitle.uppercased())
            .font(.system(size: 10.5, weight: .semibold))
            .tracking(1.0)
            .foregroundStyle(heroSubtitleColor(palette))
            .lineLimit(1)
        }

        Spacer(minLength: 8)

        if viewModel.isSignedIn && !viewModel.isLocked {
          Toggle(
            "",
            isOn: Binding(
              get: { !viewModel.isPaused },
              set: { _ in
                Task { await viewModel.togglePauseSync() }
              }
            )
          )
          .labelsHidden()
          .toggleStyle(.switch)
          .controlSize(.small)
          .disabled(viewModel.busyAction != nil)
          .help(viewModel.isPaused ? "Resume sync" : "Pause sync")
          .accessibilityLabel("Sync")
        }

        Menu {
          Button("Refresh") {
            Task { await viewModel.refreshAll() }
          }
          .disabled(viewModel.busyAction != nil)

          Button("Open in Finder") {
            Task { await viewModel.openInFinder() }
          }
          .disabled(!viewModel.isSignedIn || viewModel.isLocked)

          Divider()

          Button("Quit Outpost Drive", action: onQuitRequested)
        } label: {
          Image(systemName: "ellipsis")
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(palette.textSecondary.swiftUIColor)
            .frame(width: 24, height: 24)
            .contentShape(Rectangle())
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .frame(width: 24, height: 24)
        .help("More actions")
      }
      .padding(.horizontal, 16)
      .padding(.top, 14)
      .padding(.bottom, 12)
      .background(palette.bgChrome.swiftUIColor)

      // 5 bordered segmented tab buttons matching Linux Omarchy panel parity
      HStack(spacing: 5) {
        tabButton(
          .status,
          label: "Status",
          count: 0,
          urgent: false,
          palette: palette
        )
        tabButton(
          .offline,
          label: "Offline",
          count: viewModel.availableOfflineMarks.count,
          urgent: false,
          palette: palette
        )
        tabButton(
          .conflicts,
          label: "Conflicts",
          count: viewModel.totalIssuesCount,
          urgent: viewModel.totalIssuesCount > 0,
          palette: palette
        )
        tabButton(
          .shares,
          label: "Shares",
          count: 0,
          urgent: false,
          palette: palette
        )
        tabButton(
          .preferences,
          label: "Preferences",
          count: 0,
          urgent: false,
          palette: palette
        )
      }
      .padding(.horizontal, 16)
      .padding(.bottom, 12)
      .background(palette.bgChrome.swiftUIColor)
      .overlay(alignment: .bottom) {
        Rectangle()
          .fill(palette.borderHairline.swiftUIColor)
          .frame(height: 1)
          .padding(.horizontal, 16)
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
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
      }
      .background(palette.bgChrome.swiftUIColor)

      // Transient inline toast / notice bar
      if let notice = viewModel.notice {
        noticeToast(notice, palette: palette)
          .padding(.horizontal, 16)
          .padding(.bottom, 12)
          .padding(.top, 4)
          .background(palette.bgChrome.swiftUIColor)
      }
    }
    .frame(width: 448, height: 500)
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

  private var heroStatusSubtitle: String {
    guard let snapshot = viewModel.statusSnapshot else {
      if viewModel.isLocked { return "Locked" }
      return viewModel.isSignedIn ? "Connecting" : "Signed out"
    }
    switch snapshot.connectionState {
    case .synced:
      if snapshot.sseConnected {
        return "Up to date · Live"
      }
      return "Up to date"
    case .syncing:
      return "Syncing"
    case .connecting:
      return "Connecting"
    case .paused:
      return "Paused"
    case .offline:
      return "Offline"
    case .conflict:
      return heroIssuesSubtitle
    case .locked:
      return "Locked"
    case .appTooOld:
      return "Update required"
    case .error:
      return "Sync issue"
    case .signedOut:
      return "Signed out"
    }
  }

  private var heroIssuesSubtitle: String {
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

  private func heroSubtitleColor(_ palette: OutpostGraphitePalette) -> Color {
    switch viewModel.menuBarPresentation.iconState {
    case .conflict, .locked:
      return palette.statusErr.swiftUIColor
    case .paused, .offline:
      return palette.statusWarn.swiftUIColor
    case .syncing:
      return palette.accentText.swiftUIColor
    case .synced, .signedOut:
      return palette.textMuted.swiftUIColor
    }
  }

  private func tabButton(
    _ tab: OpenUITab,
    label: String,
    count: Int,
    urgent: Bool,
    palette: OutpostGraphitePalette
  ) -> some View {
    let selected = viewModel.selectedTab == tab
    let title = count > 0 ? "\(label) (\(count))" : label
    let fg: Color = {
      if urgent { return palette.statusErr.swiftUIColor }
      if selected { return palette.textPrimary.swiftUIColor }
      return palette.textSecondary.swiftUIColor
    }()
    let bg: Color = {
      if selected {
        return urgent ? palette.statusErrSoft.swiftUIColor : palette.bgElevated.swiftUIColor
      }
      return Color.clear
    }()
    let border: Color = {
      if urgent && selected { return palette.statusErr.swiftUIColor.opacity(0.6) }
      if urgent { return palette.statusErr.swiftUIColor.opacity(0.4) }
      if selected { return palette.borderStrong.swiftUIColor }
      return palette.borderHairline.swiftUIColor
    }()

    return Button {
      Task { await viewModel.selectTab(tab) }
    } label: {
      Text(title)
        .font(.system(size: 11.5, weight: selected ? .semibold : .medium))
        .monospacedDigit()
        .foregroundStyle(fg)
        .lineLimit(1)
        .minimumScaleFactor(0.75)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 4)
        .padding(.vertical, 6)
        .background(bg)
        .clipShape(RoundedRectangle(cornerRadius: OutpostDriveRadius.md, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: OutpostDriveRadius.md, style: .continuous)
            .strokeBorder(border, lineWidth: 1)
        )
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
