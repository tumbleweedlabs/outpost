import OutpostDriveMacCore
import SwiftUI

// MARK: - Sign In With Browser Sheet (OAuth/PKCE)

struct BrowserSignInSheet: View {
  @Environment(\.colorScheme) private var colorScheme
  @Bindable var viewModel: OfflineManagerViewModel

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)

    VStack(alignment: .leading, spacing: 12) {
      Text("Sign in with browser")
        .font(.system(size: 14.5, weight: .semibold))
        .foregroundStyle(palette.textPrimary.swiftUIColor)

      Text("Outpost Drive opens your browser using OAuth/PKCE. Your password is never entered in this app.")
        .font(.system(size: 12))
        .foregroundStyle(palette.textSecondary.swiftUIColor)
        .fixedSize(horizontal: false, vertical: true)

      VStack(alignment: .leading, spacing: 4) {
        Text("Outpost Instance URL")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(palette.textSecondary.swiftUIColor)
        TextField("https://outpost.example.com", text: $viewModel.signInInstanceURL)
          .textFieldStyle(.roundedBorder)
          .disabled(viewModel.isSigningIn)
      }

      if let err = viewModel.signInError {
        Text(err)
          .font(.system(size: 11.5))
          .foregroundStyle(palette.statusErr.swiftUIColor)
          .fixedSize(horizontal: false, vertical: true)
      }

      if viewModel.isSigningIn {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("Waiting for browser authorization…")
            .font(.system(size: 11.5))
            .foregroundStyle(palette.textSecondary.swiftUIColor)
        }
      }

      HStack {
        Spacer()
        Button("Cancel") {
          viewModel.cancelBrowserSignIn()
        }
        .buttonStyle(GraphiteButtonStyle(.ghost))

        Button("Continue in browser") {
          viewModel.startBrowserSignIn()
        }
        .buttonStyle(GraphiteButtonStyle(.primary))
        .disabled(viewModel.isSigningIn)
      }
    }
    .padding(18)
    .frame(width: 360)
    .background(palette.bgElevated.swiftUIColor)
  }
}

// MARK: - Create Share Link Sheet

struct CreateShareLinkSheet: View {
  @Environment(\.colorScheme) private var colorScheme
  @Bindable var viewModel: OfflineManagerViewModel

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)

    VStack(alignment: .leading, spacing: 12) {
      Text("New \(OutpostDriveVocabulary.shareLink)")
        .font(.system(size: 14.5, weight: .semibold))
        .foregroundStyle(palette.textPrimary.swiftUIColor)

      VStack(alignment: .leading, spacing: 5) {
        Text("File or folder in Outpost Drive")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(palette.textSecondary.swiftUIColor)

        Text(
          viewModel.createShareTargetRelativePath.isEmpty
            ? "No file or folder chosen yet"
            : viewModel.createShareTargetRelativePath
        )
        .font(.system(size: 11, design: .monospaced))
        .foregroundStyle(palette.textSecondary.swiftUIColor)
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.bgCode.swiftUIColor)
        .clipShape(RoundedRectangle(cornerRadius: OutpostDriveRadius.sm, style: .continuous))
        .lineLimit(1)
        .truncationMode(.middle)

        HStack(spacing: 6) {
          Button("Choose file…") {
            Task { await viewModel.pickShareTarget(canChooseFiles: true, canChooseDirectories: false) }
          }
          .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))

          Button("Choose folder…") {
            Task { await viewModel.pickShareTarget(canChooseFiles: false, canChooseDirectories: true) }
          }
          .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
        }
      }

      VStack(alignment: .leading, spacing: 4) {
        Text("Label (optional)")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(palette.textSecondary.swiftUIColor)
        TextField("e.g. Client review", text: $viewModel.createShareLabel)
          .textFieldStyle(.roundedBorder)
      }

      VStack(alignment: .leading, spacing: 4) {
        Text("Expiration")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(palette.textSecondary.swiftUIColor)
        Picker("Expiration", selection: $viewModel.createShareExpiryPreset) {
          ForEach(ShareLinkExpiryPreset.allCases) { preset in
            Text(preset.displayLabel).tag(preset)
          }
        }
        .labelsHidden()
        .pickerStyle(.menu)
      }

      VStack(alignment: .leading, spacing: 4) {
        Text("Optional password (min 8 characters)")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(palette.textSecondary.swiftUIColor)
        SecureField("Optional link password", text: $viewModel.createSharePassword)
          .textFieldStyle(.roundedBorder)
      }

      if let err = viewModel.createShareValidationError {
        Text(err)
          .font(.system(size: 11.5))
          .foregroundStyle(palette.statusErr.swiftUIColor)
          .fixedSize(horizontal: false, vertical: true)
      }

      HStack {
        Spacer()
        Button("Cancel") {
          viewModel.isCreateShareSheetPresented = false
        }
        .buttonStyle(GraphiteButtonStyle(.ghost))

        Button("Create & copy link") {
          Task {
            _ = await viewModel.createShareLink(
              relativePath: viewModel.createShareTargetRelativePath,
              label: viewModel.createShareLabel,
              expiryPreset: viewModel.createShareExpiryPreset,
              password: viewModel.createSharePassword
            )
          }
        }
        .buttonStyle(GraphiteButtonStyle(.primary))
        .disabled(viewModel.busyAction != nil)
      }
    }
    .padding(18)
    .frame(width: 370)
    .background(palette.bgElevated.swiftUIColor)
  }
}

// MARK: - Revoke Share Link Confirmation Sheet

struct RevokeShareLinkSheet: View {
  @Environment(\.colorScheme) private var colorScheme
  let link: DriveShareLink
  let viewModel: OfflineManagerViewModel

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    VStack(alignment: .leading, spacing: 12) {
      Text("Revoke \(OutpostDriveVocabulary.shareLink)?")
        .font(.system(size: 14.5, weight: .semibold))
        .foregroundStyle(palette.textPrimary.swiftUIColor)

      Text("Anyone with this link to \"\(link.itemName ?? link.itemPath ?? link.id)\" will immediately lose access.")
        .font(.system(size: 12))
        .foregroundStyle(palette.textSecondary.swiftUIColor)
        .fixedSize(horizontal: false, vertical: true)

      if let err = viewModel.revokeShareError, !err.isEmpty {
        Text(err)
          .font(.system(size: 11.5))
          .foregroundStyle(palette.statusErr.swiftUIColor)
          .fixedSize(horizontal: false, vertical: true)
      }

      HStack {
        Spacer()
        Button("Cancel") {
          viewModel.revokeShareError = nil
          viewModel.sharePendingRevoke = nil
        }
        .buttonStyle(GraphiteButtonStyle(.secondary))

        Button("Revoke link") {
          Task { await viewModel.revokeShareLink(id: link.id) }
        }
        .buttonStyle(GraphiteButtonStyle(.danger))
        .disabled(viewModel.busyAction != nil)
      }
    }
    .padding(18)
    .frame(width: 340)
    .background(palette.bgElevated.swiftUIColor)
  }
}

// MARK: - Conflict Confirmation Sheet

struct ConflictConfirmationSheet: View {
  @Environment(\.colorScheme) private var colorScheme
  let confirmation: PendingConflictConfirmation
  let viewModel: OfflineManagerViewModel

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    VStack(alignment: .leading, spacing: 12) {
      Text(confirmation.title)
        .font(.system(size: 14.5, weight: .semibold))
        .foregroundStyle(palette.textPrimary.swiftUIColor)

      Text(confirmation.message)
        .font(.system(size: 12))
        .foregroundStyle(palette.textSecondary.swiftUIColor)
        .fixedSize(horizontal: false, vertical: true)

      HStack {
        Spacer()
        Button("Cancel") {
          viewModel.pendingConflictConfirmation = nil
        }
        .buttonStyle(GraphiteButtonStyle(.secondary))

        Button(confirmation.confirmLabel) {
          Task { await viewModel.confirmPendingConflictResolution() }
        }
        .buttonStyle(GraphiteButtonStyle(confirmation.isDestructive ? .danger : .primary))
        .disabled(viewModel.busyAction != nil)
      }
    }
    .padding(18)
    .frame(width: 360)
    .background(palette.bgElevated.swiftUIColor)
  }
}

// MARK: - Data-Loss-Safe Sign-Out Sheet

struct SignOutFlowSheet: View {
  @Environment(\.colorScheme) private var colorScheme
  let viewModel: OfflineManagerViewModel

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)

    VStack(alignment: .leading, spacing: 12) {
      switch viewModel.signOutFlowState {
      case .idle:
        EmptyView()

      case .confirmCleanSignOut:
        Text("Sign out of Outpost Drive?")
          .font(.system(size: 14.5, weight: .semibold))
          .foregroundStyle(palette.textPrimary.swiftUIColor)
        Text("Signing out removes the Finder drive and clears local caches and Available Offline copies. If any unsent local files are detected, you will be prompted to export them before your session is revoked.")
          .font(.system(size: 12))
          .foregroundStyle(palette.textSecondary.swiftUIColor)
          .fixedSize(horizontal: false, vertical: true)

        errorLine(palette)

        HStack {
          Spacer()
          Button("Cancel") { viewModel.dismissSignOutFlow() }
            .buttonStyle(GraphiteButtonStyle(.secondary))
          Button("Sign out") {
            Task { await viewModel.confirmCleanSignOut() }
          }
          .buttonStyle(GraphiteButtonStyle(.danger))
          .disabled(viewModel.busyAction != nil)
        }

      case .preflightBlocked(let preflight):
        Text("Unsaved changes in Outpost Drive")
          .font(.system(size: 14.5, weight: .semibold))
          .foregroundStyle(palette.textPrimary.swiftUIColor)
        Text(preflightDescription(preflight))
          .font(.system(size: 12))
          .foregroundStyle(palette.textSecondary.swiftUIColor)
          .fixedSize(horizontal: false, vertical: true)

        errorLine(palette)

        VStack(spacing: 7) {
          Button(viewModel.isPaused ? "Resume & wait to sync" : "Wait to sync") {
            Task { await viewModel.signOutWaitToSync() }
          }
          .buttonStyle(GraphiteButtonStyle(.primary, fullWidth: true))
          .disabled(viewModel.busyAction != nil)

          Button("Export unsaved copies & sign out…") {
            Task { await viewModel.signOutExportAndContinue() }
          }
          .buttonStyle(GraphiteButtonStyle(.secondary, fullWidth: true))
          .disabled(viewModel.busyAction != nil)

          Button("Discard & sign out") {
            Task { await viewModel.signOutDiscardAndContinue() }
          }
          .buttonStyle(GraphiteButtonStyle(.danger, fullWidth: true))
          .disabled(viewModel.busyAction != nil)

          Button("Cancel") { viewModel.dismissSignOutFlow() }
            .buttonStyle(GraphiteButtonStyle(.ghost, fullWidth: true))
        }

      case .dirtyHoldPending(let hold):
        Text("Unsaved local files found")
          .font(.system(size: 14.5, weight: .semibold))
          .foregroundStyle(palette.textPrimary.swiftUIColor)
        Text("Outpost Drive preserved unsent local work before revoking your session. Export copies to a folder on your Mac, discard them, or cancel to reconnect.")
          .font(.system(size: 12))
          .foregroundStyle(palette.textSecondary.swiftUIColor)
          .fixedSize(horizontal: false, vertical: true)

        if !hold.dirtyRelativePaths.isEmpty || hold.conflictsCount > 0 || hold.queuedMutationPayloadsCount > 0 {
          VStack(alignment: .leading, spacing: 3) {
            ForEach(hold.dirtyRelativePaths.prefix(5), id: \.self) { path in
              Text("• \(path)")
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(palette.textSecondary.swiftUIColor)
                .lineLimit(1)
                .truncationMode(.middle)
            }
            if hold.dirtyRelativePaths.count > 5 {
              Text("…and \(hold.dirtyRelativePaths.count - 5) more file(s)")
                .font(.system(size: 11))
                .foregroundStyle(palette.textMuted.swiftUIColor)
            }
            if hold.conflictsCount > 0 {
              Text("• \(hold.conflictsCount) unresolved conflict\(hold.conflictsCount == 1 ? "" : "s")")
                .font(.system(size: 11))
                .foregroundStyle(palette.statusWarn.swiftUIColor)
            }
            if hold.queuedMutationPayloadsCount > 0 {
              Text("• \(hold.queuedMutationPayloadsCount) \(hold.queuedMutationPayloadsCount == 1 ? "Pending Change" : OutpostDriveVocabulary.pendingChanges)")
                .font(.system(size: 11))
                .foregroundStyle(palette.statusWarn.swiftUIColor)
            }
          }
          .padding(8)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(palette.bgCode.swiftUIColor)
          .clipShape(RoundedRectangle(cornerRadius: OutpostDriveRadius.sm, style: .continuous))
        }

        errorLine(palette)

        VStack(spacing: 7) {
          Button("Export unsaved copies & sign out…") {
            Task { await viewModel.signOutExportAndContinue() }
          }
          .buttonStyle(GraphiteButtonStyle(.primary, fullWidth: true))
          .disabled(viewModel.busyAction != nil)

          Button("Cancel & stay signed in") {
            Task { await viewModel.cancelSignOutDirtyHoldAndReconnect() }
          }
          .buttonStyle(GraphiteButtonStyle(.secondary, fullWidth: true))
          .disabled(viewModel.busyAction != nil)

          Button("Discard & sign out") {
            Task { await viewModel.signOutDiscardAndContinue() }
          }
          .buttonStyle(GraphiteButtonStyle(.danger, fullWidth: true))
          .disabled(viewModel.busyAction != nil)
        }

      case .lockedAccountConfirm:
        Text("Discard locked Drive data?")
          .font(.system(size: 14.5, weight: .semibold))
          .foregroundStyle(palette.textPrimary.swiftUIColor)
        Text("Your Outpost Drive session is locked. Sign in with your browser to unlock and keep unsent local files, or discard all locked local data and sign out.")
          .font(.system(size: 12))
          .foregroundStyle(palette.textSecondary.swiftUIColor)
          .fixedSize(horizontal: false, vertical: true)

        errorLine(palette)

        VStack(spacing: 7) {
          Button("Sign in with browser to unlock") {
            viewModel.requestSignInFromLockedSignOutSheet()
          }
          .buttonStyle(GraphiteButtonStyle(.primary, fullWidth: true))

          if viewModel.hasLockedPreservedDirtyFiles {
            Button("Export preserved files & sign out…") {
              Task { await viewModel.signOutExportAndContinue() }
            }
            .buttonStyle(GraphiteButtonStyle(.secondary, fullWidth: true))
            .disabled(viewModel.busyAction != nil)
          }

          Button("Discard locked data & sign out") {
            Task { await viewModel.signOutDiscardAndContinue() }
          }
          .buttonStyle(GraphiteButtonStyle(.danger, fullWidth: true))
          .disabled(viewModel.busyAction != nil)

          Button("Cancel") { viewModel.dismissSignOutFlow() }
            .buttonStyle(GraphiteButtonStyle(.ghost, fullWidth: true))
        }
      }
    }
    .padding(18)
    .frame(width: 370)
    .background(palette.bgElevated.swiftUIColor)
  }

  @ViewBuilder
  private func errorLine(_ palette: OutpostGraphitePalette) -> some View {
    if let err = viewModel.signOutError, !err.isEmpty {
      Text(err)
        .font(.system(size: 11.5))
        .foregroundStyle(palette.statusErr.swiftUIColor)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private func preflightDescription(_ preflight: DriveSignOutPreflight) -> String {
    var parts: [String] = []
    let pending = max(preflight.enumeratorPendingHintCount, preflight.queuedMutationsCount)
    if pending > 0 {
      parts.append(pending == 1 ? "1 Pending Change" : "\(pending) \(OutpostDriveVocabulary.pendingChanges)")
    }
    if preflight.inFlightTransfersCount > 0 {
      parts.append("\(preflight.inFlightTransfersCount) active transfer(s)")
    }
    let issues = preflight.conflictsCount + preflight.trashHoldsCount
    if issues > 0 {
      parts.append(issues == 1 ? "1 unresolved conflict" : "\(issues) unresolved conflicts")
    }
    if preflight.preservedDirtyFilesCount > 0 {
      parts.append("\(preflight.preservedDirtyFilesCount) preserved unsent file(s)")
    }
    let summary = parts.isEmpty ? "unsaved changes" : parts.joined(separator: ", ")
    return "You have \(summary) that have not finished syncing. Choose how to proceed:"
  }
}
