import OutpostAuthStoreCore
import OutpostDriveMacCore
import SwiftUI

struct PreferencesTabView: View {
  @Environment(\.colorScheme) private var colorScheme
  let viewModel: OfflineManagerViewModel

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)

    VStack(alignment: .leading, spacing: 10) {
      // General Preferences
      GraphiteCard {
        GraphiteSectionHeading(title: "General")

        HStack(alignment: .center, spacing: 10) {
          VStack(alignment: .leading, spacing: 2) {
            Text("Launch at Login")
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(palette.textPrimary.swiftUIColor)
            Text(launchAtLoginDetail)
              .font(.system(size: 11))
              .foregroundStyle(palette.textMuted.swiftUIColor)
          }
          Spacer()
          Toggle(
            "",
            isOn: Binding(
              get: { viewModel.preferences.launchAtLoginEnabled },
              set: { viewModel.setLaunchAtLoginEnabled($0) }
            )
          )
          .labelsHidden()
          .toggleStyle(.switch)
          .controlSize(.small)
        }

        Divider().overlay(palette.borderHairline.swiftUIColor)

        HStack(alignment: .center, spacing: 10) {
          VStack(alignment: .leading, spacing: 2) {
            Text("Check for updates")
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(palette.textPrimary.swiftUIColor)
            Text(updateCheckDetail)
              .font(.system(size: 11))
              .foregroundStyle(palette.textMuted.swiftUIColor)
          }
          Spacer()
          Toggle(
            "",
            isOn: Binding(
              get: { viewModel.preferences.updateCheckEnabled },
              set: { next in Task { await viewModel.setUpdateCheckEnabled(next) } }
            )
          )
          .labelsHidden()
          .toggleStyle(.switch)
          .controlSize(.small)
        }

        Divider().overlay(palette.borderHairline.swiftUIColor)

        HStack(alignment: .center, spacing: 10) {
          VStack(alignment: .leading, spacing: 2) {
            Text("Copy Share Link notifications")
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(palette.textPrimary.swiftUIColor)
            Text("Show a macOS toast when Finder copies a Share Link")
              .font(.system(size: 11))
              .foregroundStyle(palette.textMuted.swiftUIColor)
          }
          Spacer()
          Toggle(
            "",
            isOn: Binding(
              get: { viewModel.preferences.notificationsEnabled },
              set: { viewModel.setNotificationsEnabled($0) }
            )
          )
          .labelsHidden()
          .toggleStyle(.switch)
          .controlSize(.small)
        }
      }

      // Custom PEM CA Certificate
      GraphiteCard {
        GraphiteSectionHeading(title: "Custom CA Certificate")
        Text("Optional PEM root certificate for self-hosted private PKIs. TLS verification is always enforced.")
          .font(.system(size: 11))
          .foregroundStyle(palette.textMuted.swiftUIColor)
          .fixedSize(horizontal: false, vertical: true)

        Text(customCASummary)
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(palette.textSecondary.swiftUIColor)
          .padding(.horizontal, 8)
          .padding(.vertical, 6)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(palette.bgCode.swiftUIColor)
          .clipShape(RoundedRectangle(cornerRadius: OutpostDriveRadius.sm, style: .continuous))
          .lineLimit(2)

        HStack(spacing: 8) {
          Button("Choose PEM file…") {
            Task { await viewModel.pickCustomCACertificate() }
          }
          .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
          .disabled(viewModel.busyAction != nil)

          if viewModel.customCACertificate != nil {
            Button("Clear") {
              viewModel.clearCustomCACertificate()
            }
            .buttonStyle(GraphiteButtonStyle(.ghost, compact: true))
            .disabled(viewModel.busyAction != nil)
          }
        }
      }

      // Sandbox-safe `outpost-drive` CLI Installer
      GraphiteCard {
        HStack {
          GraphiteSectionHeading(title: "Install outpost-drive CLI")
          Spacer()
          cliStatusBadge
        }

        Text("Symlink the bundled CLI (`Contents/MacOS/outpost-drive`) onto your PATH for terminal and agent workflows.")
          .font(.system(size: 11))
          .foregroundStyle(palette.textMuted.swiftUIColor)
          .fixedSize(horizontal: false, vertical: true)

        Text(viewModel.cliInstallCommand)
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(palette.textSecondary.swiftUIColor)
          .textSelection(.enabled)
          .padding(.horizontal, 8)
          .padding(.vertical, 6)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(palette.bgCode.swiftUIColor)
          .clipShape(RoundedRectangle(cornerRadius: OutpostDriveRadius.sm, style: .continuous))

        HStack(spacing: 8) {
          Button("Copy command") {
            viewModel.copyCLIInstallCommand()
          }
          .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))

          Button("Install to folder…") {
            Task { await viewModel.installCLIToPickedFolder() }
          }
          .buttonStyle(GraphiteButtonStyle(.primary, compact: true))
          .disabled(viewModel.busyAction != nil)
        }
      }

      // Compatibility & Diagnostics
      GraphiteCard {
        HStack {
          GraphiteSectionHeading(title: "Compatibility & Diagnostics")
          Spacer()
          Button("Run Diagnostics") {
            Task { await viewModel.runDiagnostics() }
          }
          .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
          .disabled(viewModel.busyAction != nil)
        }

        HStack(spacing: 12) {
          GraphiteKeyValueCell(
            label: "App / Protocol",
            value: "v\(viewModel.appVersion) · rev \(RefreshOptions.defaultProtocolRevision)",
            monospaced: true
          )
          GraphiteKeyValueCell(
            label: "Compatibility",
            value: compatibilityLabel
          )
        }

        if let report = viewModel.diagnosticsReport {
          Divider().overlay(palette.borderHairline.swiftUIColor)
          VStack(alignment: .leading, spacing: 5) {
            ForEach(report.checks, id: \.name) { check in
              HStack(alignment: .top, spacing: 6) {
                Circle()
                  .fill(diagnosticColor(check.status, palette: palette))
                  .frame(width: 7, height: 7)
                  .padding(.top, 4)
                VStack(alignment: .leading, spacing: 1) {
                  Text(check.name)
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(palette.textPrimary.swiftUIColor)
                  Text(check.message)
                    .font(.system(size: 10.5))
                    .foregroundStyle(palette.textMuted.swiftUIColor)
                    .fixedSize(horizontal: false, vertical: true)
                }
              }
            }
          }
        }
      }

      // Drive & Account
      GraphiteCard {
        GraphiteSectionHeading(title: "Drive & Account")

        HStack(spacing: 8) {
          Button("Open in Finder") {
            Task { await viewModel.openInFinder() }
          }
          .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
          .disabled(!viewModel.isSignedIn || viewModel.isLocked)

          Button("Open Drive in browser") {
            viewModel.openDriveInBrowser()
          }
          .buttonStyle(GraphiteButtonStyle(.secondary, compact: true))
          .disabled(viewModel.instanceURL == nil)
        }

        Divider().overlay(palette.borderHairline.swiftUIColor)

        HStack(alignment: .center, spacing: 8) {
          Text(accountSummary)
            .font(.system(size: 11))
            .foregroundStyle(palette.textMuted.swiftUIColor)
            .lineLimit(1)
            .truncationMode(.middle)
          Spacer(minLength: 6)
          if !viewModel.isSignedIn {
            Button("Sign in with browser") {
              viewModel.presentSignInSheet()
            }
            .buttonStyle(GraphiteButtonStyle(.primary, compact: true))
          }
          if viewModel.isSignedIn || viewModel.isLocked {
            Button("Sign out…") {
              Task { await viewModel.beginSignOutFlow() }
            }
            .buttonStyle(GraphiteButtonStyle(.dangerGhost, compact: true))
            .disabled(viewModel.busyAction != nil)
          }
        }
      }
    }
  }

  private var launchAtLoginDetail: String {
    if let err = viewModel.launchAtLoginError, !err.isEmpty {
      return "Launch at Login error: \(err)"
    }
    switch viewModel.launchAtLoginStatus {
    case .requiresApproval:
      return "Needs approval in System Settings → Login Items & Extensions"
    case .enabled:
      return "Starts Outpost Drive automatically when you sign in"
    case .notRegistered, .notFound:
      return "Start Outpost Drive automatically when you sign in (opt-out)"
    }
  }

  private var updateCheckDetail: String {
    if viewModel.updateStatus?.state == .disabledByInstance {
      return "Disabled by your Instance's external lookups policy"
    }
    return "Daily zero-telemetry GitHub Releases check (honors Instance policy)"
  }

  private var customCASummary: String {
    guard let doc = viewModel.customCACertificate else {
      return "Using macOS system root certificates only"
    }
    let name = doc.sourceFilename ?? "Custom PEM"
    let fp = doc.sha256Fingerprints.first.map { String($0.prefix(16)) + "…" } ?? ""
    return "\(name) (\(doc.certificateCount) cert\(doc.certificateCount == 1 ? "" : "s")) \(fp)"
  }

  @ViewBuilder
  private var cliStatusBadge: some View {
    switch viewModel.cliInstallStatus {
    case .installed:
      GraphiteBadge(text: "Installed", tone: .ok)
    case .pointingElsewhere:
      GraphiteBadge(text: "Different target", tone: .warn)
    case .regularFileConflict:
      GraphiteBadge(text: "File conflict", tone: .err)
    case .notInstalled:
      GraphiteBadge(text: "Not linked", tone: .neutral)
    }
  }

  private var compatibilityLabel: String {
    guard let compat = viewModel.compatibilityState else { return "Compatible" }
    switch compat.status {
    case .ok: return "Compatible"
    case .updateSoon: return "Update soon"
    case .appTooOld: return "Update required (426)"
    }
  }

  private var accountSummary: String {
    if viewModel.isLocked {
      return "Locked — sign in via browser or sign out"
    }
    if viewModel.isSignedIn, let url = viewModel.instanceURL {
      return "Signed in to \(url)"
    }
    return "Not signed in"
  }

  private func diagnosticColor(_ status: DiagnosticCheckStatus, palette: OutpostGraphitePalette) -> Color {
    switch status {
    case .pass: return palette.statusOk.swiftUIColor
    case .warn: return palette.statusWarn.swiftUIColor
    case .fail: return palette.statusErr.swiftUIColor
    case .skipped: return palette.textMuted.swiftUIColor
    }
  }
}
