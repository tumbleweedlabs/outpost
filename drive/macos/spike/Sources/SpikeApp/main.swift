import AppKit
@preconcurrency import FileProvider
import Foundation
import SpikeCore

// MARK: - Helper to collect materialized items without sleeps

private final class MaterializedCollector: NSObject, NSFileProviderEnumerationObserver, @unchecked Sendable {
    struct Entry: Codable, Sendable {
        let itemID: String
        let filename: String
        let documentSize: Int64?
        let contentPolicy: Int
    }

    private let lock = NSLock()
    private var entries: [Entry] = []
    private let continuation: CheckedContinuation<[Entry], Error>
    private var finished = false

    init(continuation: CheckedContinuation<[Entry], Error>) {
        self.continuation = continuation
    }

    func didEnumerate(_ updatedItems: [NSFileProviderItemProtocol]) {
        lock.lock()
        defer { lock.unlock() }
        for item in updatedItems {
            entries.append(Entry(
                itemID: item.itemIdentifier.rawValue,
                filename: item.filename,
                documentSize: item.documentSize??.int64Value,
                contentPolicy: item.contentPolicy?.rawValue ?? -1
            ))
        }
    }

    func finishEnumerating(upTo nextPage: NSFileProviderPage?) {
        lock.lock()
        guard !finished else { lock.unlock(); return }
        finished = true
        let snapshot = entries
        lock.unlock()
        continuation.resume(returning: snapshot)
    }

    func finishEnumeratingWithError(_ error: Error) {
        lock.lock()
        guard !finished else { lock.unlock(); return }
        finished = true
        lock.unlock()
        continuation.resume(throwing: error)
    }
}

private func collectMaterialized(for domain: NSFileProviderDomain) async throws -> [MaterializedCollector.Entry] {
    guard let manager = NSFileProviderManager(for: domain) else {
        throw NSError(domain: "OutpostDriveSpike", code: 1, userInfo: [NSLocalizedDescriptionKey: "NSFileProviderManager(for:) returned nil"])
    }
    let enumerator = manager.enumeratorForMaterializedItems()
    return try await withCheckedThrowingContinuation { continuation in
        let collector = MaterializedCollector(continuation: continuation)
        enumerator.enumerateItems(for: collector, startingAt: NSFileProviderPage(Data()))
    }
}

// MARK: - Wake Receipt App Delegate (for closed-app wake tests)

private final class SpikeAppDelegate: NSObject, NSApplicationDelegate {
    private let config: SpikeConfig
    private let wakeNonceFromArgs: String?
    private let autoQuitFromArgs: Bool

    init(config: SpikeConfig, wakeNonceFromArgs: String?, autoQuitFromArgs: Bool) {
        self.config = config
        self.wakeNonceFromArgs = wakeNonceFromArgs
        self.autoQuitFromArgs = autoQuitFromArgs
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let nonce = wakeNonceFromArgs {
            writeWakeReceipt(nonce: nonce, source: "bundleURL-args", urlString: nil)
            if autoQuitFromArgs {
                NSApplication.shared.terminate(nil)
            }
        }
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls {
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
            let nonce = comps?.queryItems?.first(where: { $0.name == "nonce" })?.value ?? UUID().uuidString
            let autoQuit = comps?.queryItems?.first(where: { $0.name == "autoQuit" })?.value == "1"
            writeWakeReceipt(nonce: nonce, source: "urlScheme", urlString: url.absoluteString)
            if autoQuit {
                NSApplication.shared.terminate(nil)
            }
        }
    }

    private func writeWakeReceipt(nonce: String, source: String, urlString: String?) {
        guard let container = AppGroupProbe.resolveContainerURL(appGroupID: config.appGroupID) else {
            return
        }
        let dir = container.appendingPathComponent("spike-state", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let receipt = SpikeProbeResult(
            probe: "wake-receipt",
            actor: "app",
            status: .pass,
            detail: "Companion .app woke via \(source)",
            metadata: [
                "nonce": nonce,
                "source": source,
                "url": urlString ?? "",
                "pid": String(ProcessInfo.processInfo.processIdentifier),
                "bundleID": Bundle.main.bundleIdentifier ?? "<nil>",
            ]
        )
        let file = dir.appendingPathComponent("wake-receipt-\(nonce).json")
        try? Data(SpikeJSON.encode(receipt).utf8).write(to: file, options: .atomic)
    }
}

// MARK: - Probe Runner

private func runProbe(args: [String], config: SpikeConfig) async -> Int32 {
    guard let probeIdx = args.firstIndex(of: "--probe"), probeIdx + 1 < args.count else {
        return 2
    }
    let command = args[probeIdx + 1]
    func flagValue(_ name: String) -> String? {
        guard let idx = args.firstIndex(of: name), idx + 1 < args.count else { return nil }
        return args[idx + 1]
    }

    let domain = NSFileProviderDomain(
        identifier: NSFileProviderDomainIdentifier(config.domainIdentifier),
        displayName: config.domainDisplayName
    )
    domain.supportsSyncingTrash = false

    switch command {
    case "appgroup":
        let nonce = flagValue("--nonce") ?? UUID().uuidString
        guard let container = AppGroupProbe.resolveContainerURL(appGroupID: config.appGroupID) else {
            let res = SpikeProbeResult(probe: "appgroup", actor: "app", status: .fail, detail: "containerURL returned nil")
            print(SpikeJSON.encode(res))
            return 1
        }
        let write = AppGroupProbe.writeMarker(in: container, actor: "app", nonce: nonce)
        let read = AppGroupProbe.readMarkers(in: container)
        let res = SpikeProbeResult(
            probe: "appgroup",
            actor: "app",
            status: (write.status == .pass && read.status == .pass) ? .pass : .fail,
            detail: write.detail,
            metadata: [
                "containerPath": container.path,
                "excludedFromBackup": String(write.excludedFromBackup),
                "markers": SpikeJSON.encode(read.markers, pretty: false),
            ]
        )
        print(SpikeJSON.encode(res))
        return res.status == .pass ? 0 : 1

    case "keychain-write":
        let nonce = flagValue("--nonce") ?? UUID().uuidString
        let res = DataProtectionKeychainProbe.write(
            value: nonce,
            service: config.keychainService,
            account: config.keychainAccount,
            accessGroup: config.keychainAccessGroup,
            actor: "app"
        )
        print(SpikeJSON.encode(res))
        return res.status == .pass ? 0 : 1

    case "keychain-read":
        let expectedValue = flagValue("--expect-value")
        let raw = DataProtectionKeychainProbe.read(
            service: config.keychainService,
            account: config.keychainAccount,
            accessGroup: config.keychainAccessGroup,
            actor: "app"
        )
        let matched = (expectedValue == nil) || (raw.value == expectedValue)
        let finalStatus: SpikeStatus = (raw.status == .pass && matched) ? .pass : .fail
        let finalDetail = matched
            ? raw.detail
            : "Keychain value mismatch: expected '\(expectedValue ?? "")', got '\(raw.value ?? "<nil>")'"
        let res = KeychainProbeResult(
            status: finalStatus,
            operation: raw.operation,
            actor: raw.actor,
            accessGroup: raw.accessGroup,
            classification: raw.classification,
            value: raw.value,
            detail: finalDetail
        )
        print(SpikeJSON.encode(res))
        return finalStatus == .pass ? 0 : 1

    case "keychain-delete":
        let res = DataProtectionKeychainProbe.delete(
            service: config.keychainService,
            account: config.keychainAccount,
            accessGroup: config.keychainAccessGroup,
            actor: "app"
        )
        print(SpikeJSON.encode(res))
        return res.status == .pass ? 0 : 1

    case "ats":
        let v4 = await LoopbackATSProbe.probe(family: .ipv4)
        let v6 = await LoopbackATSProbe.probe(family: .ipv6)
        let ok = (v4.status == .pass && v6.status == .pass)
        let res = SpikeProbeResult(
            probe: "ats-loopback",
            actor: "app",
            status: ok ? .pass : .fail,
            detail: ok ? "Sandboxed .app reached IPv4 and IPv6 plaintext loopback under strict ATS" : "ATS loopback failed in .app",
            metadata: [
                "ipv4Status": v4.status.rawValue,
                "ipv4Detail": v4.detail,
                "ipv6Status": v6.status.rawValue,
                "ipv6Detail": v6.detail,
            ]
        )
        print(SpikeJSON.encode(res))
        return ok ? 0 : 1

    case "domain-add":
        let supportsTrash = (flagValue("--supports-trash") == "true") || args.contains("--supports-trash=true")
        domain.supportsSyncingTrash = supportsTrash
        let testingMode = args.contains("--testing-mode")
        if testingMode {
            domain.testingModes = [.alwaysEnabled]
        }
        do {
            try await NSFileProviderManager.add(domain)
            let res = SpikeProbeResult(
                probe: "domain-add",
                actor: "app",
                status: .pass,
                detail: "Registered domain \(config.domainIdentifier) (supportsSyncingTrash=\(supportsTrash), testingMode=\(testingMode))"
            )
            print(SpikeJSON.encode(res))
            return 0
        } catch {
            let nsErr = error as NSError
            let res = SpikeProbeResult(
                probe: "domain-add",
                actor: "app",
                status: .fail,
                detail: "addDomain failed: \(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)",
                metadata: ["testingMode": String(testingMode), "supportsSyncingTrash": String(supportsTrash)]
            )
            print(SpikeJSON.encode(res))
            return 1
        }

    case "domain-list":
        do {
            let domains = try await NSFileProviderManager.domains()
            let summary = domains.map { "\($0.identifier.rawValue)(trash=\($0.supportsSyncingTrash),userEnabled=\($0.userEnabled),disconnected=\($0.isDisconnected))" }
            let res = SpikeProbeResult(
                probe: "domain-list",
                actor: "app",
                status: .pass,
                detail: "Found \(domains.count) domain(s)",
                metadata: ["domains": summary.joined(separator: ", ")]
            )
            print(SpikeJSON.encode(res))
            return 0
        } catch {
            let nsErr = error as NSError
            let res = SpikeProbeResult(probe: "domain-list", actor: "app", status: .fail, detail: "\(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)")
            print(SpikeJSON.encode(res))
            return 1
        }

    case "domain-remove-preserve":
        let expectFile = flagValue("--expect-file")
        let expectContent = flagValue("--expect-content")

        func collectRegularFiles(under root: URL) throws -> [(name: String, data: Data)] {
            var collected: [(String, Data)] = []
            let children = try FileManager.default.contentsOfDirectory(
                at: root,
                includingPropertiesForKeys: [.isDirectoryKey, .isRegularFileKey]
            )
            for child in children {
                let vals = try child.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey])
                if vals.isDirectory == true {
                    collected.append(contentsOf: try collectRegularFiles(under: child))
                } else if vals.isRegularFile == true {
                    let data = try Data(contentsOf: child)
                    collected.append((child.lastPathComponent, data))
                }
            }
            return collected
        }

        do {
            let preservedURL = try await NSFileProviderManager.remove(domain, mode: .preserveDirtyUserData)
            guard let preservedURL else {
                let unexpectedNil = (expectFile != nil)
                let res = SpikeProbeResult(
                    probe: "preserve-dirty-read",
                    actor: "app",
                    status: unexpectedNil ? .fail : .pass,
                    detail: unexpectedNil
                        ? "Expected preserved folder containing \(expectFile!), but remove(.preserveDirtyUserData) returned nil"
                        : "NSFileProviderManager.remove(.preserveDirtyUserData) returned nil preservedLocation (no dirty items were pending)",
                    metadata: ["preservedLocation": "<nil>"]
                )
                print(SpikeJSON.encode(res))
                return unexpectedNil ? 1 : 0
            }

            // Probe reading both WITHOUT and WITH startAccessingSecurityScopedResource()
            var directReadOK = false
            var directReadError = ""
            var scopedReadOK = false
            var scopedReadError = ""
            var discoveredFiles: [String] = []
            var matchedExpectedFile = (expectFile == nil)
            var matchedExpectedContent = (expectContent == nil)

            do {
                _ = try FileManager.default.contentsOfDirectory(at: preservedURL, includingPropertiesForKeys: nil)
                directReadOK = true
            } catch {
                directReadError = error.localizedDescription
            }

            let scopedStarted = preservedURL.startAccessingSecurityScopedResource()
            defer {
                if scopedStarted {
                    preservedURL.stopAccessingSecurityScopedResource()
                }
            }
            do {
                let files = try collectRegularFiles(under: preservedURL)
                for (name, data) in files {
                    discoveredFiles.append("\(name) (\(data.count) bytes)")
                    if let expectFile, name == expectFile {
                        matchedExpectedFile = true
                        if let expectContent {
                            let text = String(data: data, encoding: .utf8) ?? ""
                            if text.contains(expectContent) {
                                matchedExpectedContent = true
                            }
                        }
                    }
                }
                scopedReadOK = true
            } catch {
                scopedReadError = error.localizedDescription
            }

            // Clean up preserved test folder
            try? FileManager.default.removeItem(at: preservedURL)

            let ok = (directReadOK || scopedReadOK) && matchedExpectedFile && matchedExpectedContent
            let res = SpikeProbeResult(
                probe: "preserve-dirty-read",
                actor: "app",
                status: ok ? .pass : .fail,
                detail: ok
                    ? "Sandboxed .app read preservedDirtyUserData folder and verified expected dirty file"
                    : "Sandboxed .app failed to read or verify expected file in preservedDirtyUserData folder",
                metadata: [
                    "preservedLocation": preservedURL.path,
                    "directReadOK": String(directReadOK),
                    "directReadError": directReadError,
                    "securityScopeStarted": String(scopedStarted),
                    "scopedReadOK": String(scopedReadOK),
                    "scopedReadError": scopedReadError,
                    "discoveredFiles": discoveredFiles.joined(separator: "; "),
                    "matchedExpectedFile": String(matchedExpectedFile),
                    "matchedExpectedContent": String(matchedExpectedContent),
                ]
            )
            print(SpikeJSON.encode(res))
            return ok ? 0 : 1
        } catch {
            let nsErr = error as NSError
            let res = SpikeProbeResult(
                probe: "preserve-dirty-read",
                actor: "app",
                status: .fail,
                detail: "remove(.preserveDirtyUserData) failed: \(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)"
            )
            print(SpikeJSON.encode(res))
            return 1
        }

    case "domain-disconnect":
        guard let manager = NSFileProviderManager(for: domain) else {
            let res = SpikeProbeResult(probe: "app-domain-disconnect", actor: "app", status: .fail, detail: "NSFileProviderManager(for:) returned nil")
            print(SpikeJSON.encode(res))
            return 1
        }
        do {
            try await manager.disconnect(reason: "Outpost Drive Spike App Disconnect", options: [.temporary])
            try await manager.reconnect()
            let res = SpikeProbeResult(probe: "app-domain-disconnect", actor: "app", status: .pass, detail: "Sandboxed .app called disconnect(.temporary) and reconnect() cleanly")
            print(SpikeJSON.encode(res))
            return 0
        } catch {
            let nsErr = error as NSError
            let res = SpikeProbeResult(probe: "app-domain-disconnect", actor: "app", status: .fail, detail: "\(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)")
            print(SpikeJSON.encode(res))
            return 1
        }

    case "domain-remove-all":
        do {
            _ = try await NSFileProviderManager.remove(domain, mode: .removeAll)
            let res = SpikeProbeResult(probe: "domain-remove-all", actor: "app", status: .pass, detail: "Removed domain with .removeAll")
            print(SpikeJSON.encode(res))
            return 0
        } catch {
            let nsErr = error as NSError
            let res = SpikeProbeResult(probe: "domain-remove-all", actor: "app", status: .fail, detail: "\(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)")
            print(SpikeJSON.encode(res))
            return 1
        }

    case "materialized":
        do {
            let entries = try await collectMaterialized(for: domain)
            let res = SpikeProbeResult(
                probe: "materialized",
                actor: "app",
                status: .pass,
                detail: "Enumerated \(entries.count) materialized item(s)",
                metadata: ["items": SpikeJSON.encode(entries, pretty: false)]
            )
            print(SpikeJSON.encode(res))
            return 0
        } catch {
            let nsErr = error as NSError
            let res = SpikeProbeResult(probe: "materialized", actor: "app", status: .fail, detail: "\(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)")
            print(SpikeJSON.encode(res))
            return 1
        }

    default:
        let res = SpikeProbeResult(probe: command, actor: "app", status: .fail, detail: "Unknown probe command: \(command)")
        print(SpikeJSON.encode(res))
        return 2
    }
}

// MARK: - Entry Point

let args = CommandLine.arguments
let config = SpikeConfig.fromEnvironment()

if args.contains("--probe") {
    let semaphore = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var exitCode: Int32 = 0
    Task.detached {
        exitCode = await runProbe(args: args, config: config)
        semaphore.signal()
    }
    semaphore.wait()
    exit(exitCode)
} else {
    let wakeNonce: String? = {
        guard let idx = args.firstIndex(of: "--wake-nonce"), idx + 1 < args.count else { return nil }
        return args[idx + 1]
    }()
    let autoQuit = args.contains("--auto-quit")

    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let delegate = SpikeAppDelegate(config: config, wakeNonceFromArgs: wakeNonce, autoQuitFromArgs: autoQuit)
    app.delegate = delegate
    app.run()
}
