import Foundation

public struct SpikeConfig: Sendable, Codable, Equatable {
    public let teamID: String
    public let appBundleID: String
    public let extensionBundleID: String
    public let cliBundleID: String
    public let appGroupID: String
    public let keychainAccessGroup: String
    public let domainIdentifier: String
    public let domainDisplayName: String
    public let xpcServiceName: String
    public let urlScheme: String
    public let keychainService: String
    public let keychainAccount: String

    public init(
        teamID: String = "89YC3TME7T",
        appBundleID: String = "com.tumbleweedlabs.outpost.drive.spike",
        domainIdentifier: String = "outpost-drive-spike-domain",
        domainDisplayName: String = "Outpost Drive Spike"
    ) {
        self.teamID = teamID
        self.appBundleID = appBundleID
        self.extensionBundleID = "\(appBundleID).file-provider"
        self.cliBundleID = "\(appBundleID).cli"
        self.appGroupID = "\(teamID).\(appBundleID)"
        self.keychainAccessGroup = "\(teamID).\(appBundleID)"
        self.domainIdentifier = domainIdentifier
        self.domainDisplayName = domainDisplayName
        self.xpcServiceName = "\(appBundleID).control"
        self.urlScheme = "outpost-drive-spike"
        self.keychainService = "\(appBundleID).probe"
        self.keychainAccount = "shared-token"
    }

    /// Resolves identifiers from the current bundle's Info.plist when available
    /// (works across `.app`, system-launched `.appex`, and direct CLI), falling back
    /// to optional environment overrides or canonical defaults.
    public static func fromEnvironment(_ env: [String: String] = ProcessInfo.processInfo.environment) -> SpikeConfig {
        let info = Bundle.main.infoDictionary ?? [:]
        var resolvedTeam = env["OUTPOST_SPIKE_TEAM_ID"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var resolvedAppBundle = env["OUTPOST_SPIKE_APP_BUNDLE_ID"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        if let nsExt = info["NSExtension"] as? [String: Any],
           let docGroup = nsExt["NSExtensionFileProviderDocumentGroup"] as? String,
           let dotIdx = docGroup.firstIndex(of: ".") {
            if resolvedTeam.isEmpty {
                resolvedTeam = String(docGroup[..<dotIdx])
            }
            if resolvedAppBundle.isEmpty {
                resolvedAppBundle = String(docGroup[docGroup.index(after: dotIdx)...])
            }
        } else if let bundleID = Bundle.main.bundleIdentifier, resolvedAppBundle.isEmpty {
            if bundleID.hasSuffix(".cli") {
                resolvedAppBundle = String(bundleID.dropLast(4))
            } else if bundleID.hasSuffix(".file-provider") {
                resolvedAppBundle = String(bundleID.dropLast(14))
            } else if bundleID.contains("outpost") {
                resolvedAppBundle = bundleID
            }
        }

        return SpikeConfig(
            teamID: resolvedTeam.isEmpty ? "89YC3TME7T" : resolvedTeam,
            appBundleID: resolvedAppBundle.isEmpty ? "com.tumbleweedlabs.outpost.drive.spike" : resolvedAppBundle
        )
    }
}
