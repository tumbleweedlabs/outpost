import AppKit
import Darwin
@preconcurrency import FileProvider
import Foundation
import SpikeCore

// MARK: - Zero-sleep file watcher using DispatchSource

private func waitForFileCreation(at fileURL: URL, timeoutSeconds: Double) -> Bool {
    let dirURL = fileURL.deletingLastPathComponent()
    try? FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true)

    if FileManager.default.fileExists(atPath: fileURL.path) {
        return true
    }

    let fd = open(dirURL.path, O_EVTONLY)
    guard fd >= 0 else { return false }

    let semaphore = DispatchSemaphore(value: 0)
    let queue = DispatchQueue(label: "com.tumbleweedlabs.outpost.drive.spike.file-watch")
    let source = DispatchSource.makeFileSystemObjectSource(
        fileDescriptor: fd,
        eventMask: [.write, .rename, .extend, .attrib],
        queue: queue
    )

    let resolved = NSLock()
    var signaled = false

    func finishIfPresent() {
        guard FileManager.default.fileExists(atPath: fileURL.path) else { return }
        resolved.lock()
        let shouldSignal = !signaled
        signaled = true
        resolved.unlock()
        if shouldSignal {
            source.cancel()
            semaphore.signal()
        }
    }

    source.setEventHandler {
        finishIfPresent()
    }
    source.setCancelHandler {
        close(fd)
    }
    source.resume()

    // Re-check immediately after arming the watcher to eliminate any race.
    finishIfPresent()

    let waitResult = semaphore.wait(timeout: .now() + timeoutSeconds)
    resolved.lock()
    let wasSignaled = signaled
    signaled = true
    resolved.unlock()
    if !wasSignaled {
        source.cancel()
    }
    return waitResult == .success || FileManager.default.fileExists(atPath: fileURL.path)
}

private func jsonStatusExitCode(_ jsonText: String) -> Int32 {
    guard let data = jsonText.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let status = obj["status"] as? String else {
        return 1
    }
    return status == "pass" ? 0 : 1
}

// MARK: - XPC Helper

private final class OneShotGate: @unchecked Sendable {
    private let lock = NSLock()
    private var triggered = false

    func tryFire() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !triggered else { return false }
        triggered = true
        return true
    }
}

private func connectToSpikeXPC(domain: NSFileProviderDomain, serviceName: String) async throws -> (NSXPCConnection, SpikeControlXPCProtocol) {
    guard let manager = NSFileProviderManager(for: domain) else {
        throw NSError(domain: "OutpostDriveSpikeCLI", code: 1, userInfo: [NSLocalizedDescriptionKey: "NSFileProviderManager(for:) returned nil"])
    }
    guard let service = try await manager.service(named: NSFileProviderServiceName(serviceName), for: .rootContainer) else {
        throw NSError(domain: "OutpostDriveSpikeCLI", code: 3, userInfo: [NSLocalizedDescriptionKey: "Service \(serviceName) returned nil"])
    }
    let connection = try await service.fileProviderConnection()
    connection.remoteObjectInterface = NSXPCInterface(with: SpikeControlXPCProtocol.self)
    connection.resume()

    guard let proxy = connection.remoteObjectProxyWithErrorHandler({ _ in }) as? SpikeControlXPCProtocol else {
        connection.invalidate()
        throw NSError(domain: "OutpostDriveSpikeCLI", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to cast XPC proxy"])
    }
    return (connection, proxy)
}

private func invokeXPC(
    domain: NSFileProviderDomain,
    serviceName: String,
    call: @escaping @Sendable (SpikeControlXPCProtocol, @escaping @Sendable (String) -> Void) -> Void
) async throws -> String {
    let (connection, _) = try await connectToSpikeXPC(domain: domain, serviceName: serviceName)
    defer { connection.invalidate() }

    return try await withCheckedThrowingContinuation { continuation in
        let gate = OneShotGate()
        let finish: @Sendable (Result<String, Error>) -> Void = { result in
            guard gate.tryFire() else { return }
            switch result {
            case .success(let value):
                continuation.resume(returning: value)
            case .failure(let error):
                continuation.resume(throwing: error)
            }
        }

        guard let proxy = connection.remoteObjectProxyWithErrorHandler({ error in
            finish(.failure(error))
        }) as? SpikeControlXPCProtocol else {
            finish(.failure(NSError(domain: "OutpostDriveSpikeCLI", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to create XPC proxy"])))
            return
        }
        call(proxy) { response in
            finish(.success(response))
        }
    }
}

// MARK: - Materialized Collector

private final class CLIMaterializedCollector: NSObject, NSFileProviderEnumerationObserver, @unchecked Sendable {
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

// MARK: - CLI Dispatcher

private func runCLI() async -> Int32 {
    let args = Array(CommandLine.arguments.dropFirst())
    let config = SpikeConfig.fromEnvironment()
    let domain = NSFileProviderDomain(
        identifier: NSFileProviderDomainIdentifier(config.domainIdentifier),
        displayName: config.domainDisplayName
    )
    domain.supportsSyncingTrash = false

    func flagValue(_ name: String) -> String? {
        guard let idx = args.firstIndex(of: name), idx + 1 < args.count else { return nil }
        return args[idx + 1]
    }

    guard let cmd = args.first else {
        fputs("Usage: outpost-drive <whoami|appgroup|keychain|ats|domain|xpc|inspect|watch-event> [options]\n", stderr)
        return 2
    }

    switch cmd {
    case "whoami":
        let argv0 = CommandLine.arguments.first ?? ""
        let resolvedExec = Bundle.main.executableURL?.resolvingSymlinksInPath().path ?? ""
        let standardizedArgv0 = argv0.contains("/")
            ? URL(fileURLWithPath: argv0).standardizedFileURL.path
            : argv0
        let invokedViaSymlinkOrPath = (standardizedArgv0 != resolvedExec)
        let res = SpikeProbeResult(
            probe: "cli-whoami",
            actor: "cli",
            status: (Bundle.main.bundleIdentifier == config.cliBundleID) ? .pass : .fail,
            detail: "Resolved nested CLI bundle identity",
            metadata: [
                "argv0": argv0,
                "resolvedExecutable": resolvedExec,
                "invokedViaSymlinkOrPath": String(invokedViaSymlinkOrPath),
                "bundleID": Bundle.main.bundleIdentifier ?? "<nil>",
                "expectedBundleID": config.cliBundleID,
                "bundleURL": Bundle.main.bundleURL.path,
                "pid": String(ProcessInfo.processInfo.processIdentifier),
            ]
        )
        print(SpikeJSON.encode(res))
        return res.status == .pass ? 0 : 1

    case "appgroup":
        let nonce = flagValue("--nonce") ?? UUID().uuidString
        guard let container = AppGroupProbe.resolveContainerURL(appGroupID: config.appGroupID) else {
            let res = SpikeProbeResult(probe: "appgroup", actor: "cli", status: .fail, detail: "containerURL returned nil")
            print(SpikeJSON.encode(res))
            return 1
        }
        let write = AppGroupProbe.writeMarker(in: container, actor: "cli", nonce: nonce)
        let read = AppGroupProbe.readMarkers(in: container)
        let res = SpikeProbeResult(
            probe: "appgroup",
            actor: "cli",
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

    case "keychain":
        let sub = args.count > 1 ? args[1] : "read"
        switch sub {
        case "write":
            let nonce = flagValue("--nonce") ?? UUID().uuidString
            let res = DataProtectionKeychainProbe.write(
                value: nonce,
                service: config.keychainService,
                account: config.keychainAccount,
                accessGroup: config.keychainAccessGroup,
                actor: "cli"
            )
            print(SpikeJSON.encode(res))
            return res.status == .pass ? 0 : 1
        case "read":
            let expectedValue = flagValue("--expect-value")
            let raw = DataProtectionKeychainProbe.read(
                service: config.keychainService,
                account: config.keychainAccount,
                accessGroup: config.keychainAccessGroup,
                actor: "cli"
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
        case "delete":
            let res = DataProtectionKeychainProbe.delete(
                service: config.keychainService,
                account: config.keychainAccount,
                accessGroup: config.keychainAccessGroup,
                actor: "cli"
            )
            print(SpikeJSON.encode(res))
            return res.status == .pass ? 0 : 1
        default:
            fputs("Unknown keychain subcommand: \(sub)\n", stderr)
            return 2
        }

    case "ats":
        let v4 = await LoopbackATSProbe.probe(family: .ipv4)
        let v6 = await LoopbackATSProbe.probe(family: .ipv6)
        let ok = (v4.status == .pass && v6.status == .pass)
        let res = SpikeProbeResult(
            probe: "ats-loopback",
            actor: "cli",
            status: ok ? .pass : .fail,
            detail: ok ? "CLI reached IPv4 and IPv6 plaintext loopback under strict ATS" : "ATS loopback failed in CLI",
            metadata: [
                "ipv4Status": v4.status.rawValue,
                "ipv4Detail": v4.detail,
                "ipv6Status": v6.status.rawValue,
                "ipv6Detail": v6.detail,
            ]
        )
        print(SpikeJSON.encode(res))
        return ok ? 0 : 1

    case "domain":
        let sub = args.count > 1 ? args[1] : "list"
        switch sub {
        case "add":
            let supportsTrash = (flagValue("--supports-trash") == "true") || args.contains("--supports-trash=true")
            domain.supportsSyncingTrash = supportsTrash
            let testingMode = args.contains("--testing-mode")
            if testingMode {
                domain.testingModes = [.alwaysEnabled]
            }
            do {
                try await NSFileProviderManager.add(domain)
                let res = SpikeProbeResult(
                    probe: "cli-domain-add",
                    actor: "cli",
                    status: .pass,
                    detail: "CLI registered domain \(config.domainIdentifier) (supportsSyncingTrash=\(supportsTrash), testingMode=\(testingMode))"
                )
                print(SpikeJSON.encode(res))
                return 0
            } catch {
                let nsErr = error as NSError
                let res = SpikeProbeResult(
                    probe: "cli-domain-add",
                    actor: "cli",
                    status: .fail,
                    detail: "addDomain failed from CLI: \(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)"
                )
                print(SpikeJSON.encode(res))
                return 1
            }

        case "list":
            do {
                let domains = try await NSFileProviderManager.domains()
                let desc = domains.map { "\($0.identifier.rawValue)(trash=\($0.supportsSyncingTrash),userEnabled=\($0.userEnabled),disconnected=\($0.isDisconnected))" }
                let res = SpikeProbeResult(
                    probe: "cli-domain-list",
                    actor: "cli",
                    status: .pass,
                    detail: "CLI listed \(domains.count) domain(s)",
                    metadata: ["domains": desc.joined(separator: ", ")]
                )
                print(SpikeJSON.encode(res))
                return 0
            } catch {
                let nsErr = error as NSError
                let res = SpikeProbeResult(probe: "cli-domain-list", actor: "cli", status: .fail, detail: "\(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)")
                print(SpikeJSON.encode(res))
                return 1
            }

        case "url":
            guard let manager = NSFileProviderManager(for: domain) else {
                let res = SpikeProbeResult(probe: "cli-getUserVisibleURL", actor: "cli", status: .fail, detail: "NSFileProviderManager(for:) returned nil")
                print(SpikeJSON.encode(res))
                return 1
            }
            do {
                let url = try await manager.getUserVisibleURL(for: .rootContainer)
                let res = SpikeProbeResult(
                    probe: "cli-getUserVisibleURL",
                    actor: "cli",
                    status: .pass,
                    detail: "Resolved CloudStorage user-visible URL from CLI",
                    metadata: ["url": url.path]
                )
                print(SpikeJSON.encode(res))
                return 0
            } catch {
                let nsErr = error as NSError
                let res = SpikeProbeResult(probe: "cli-getUserVisibleURL", actor: "cli", status: .fail, detail: "\(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)")
                print(SpikeJSON.encode(res))
                return 1
            }

        case "docgroup":
            guard let manager = NSFileProviderManager(for: domain) else {
                let res = SpikeProbeResult(probe: "cli-documentGroup", actor: "cli", status: .fail, detail: "NSFileProviderManager(for:) returned nil")
                print(SpikeJSON.encode(res))
                return 1
            }
            // Note: NSFileProviderManager.documentStorageURL is API_UNAVAILABLE(macos).
            // On macOS, NSExtensionFileProviderDocumentGroup names the App Group shared between
            // .app, .appex, and in-bundle CLI helpers (NSFileProviderManager.h lines 40-44).
            guard let docGroupURL = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: config.appGroupID) else {
                let res = SpikeProbeResult(probe: "cli-documentGroup", actor: "cli", status: .fail, detail: "containerURL returned nil for \(config.appGroupID)")
                print(SpikeJSON.encode(res))
                return 1
            }
            let probeDir = docGroupURL.appendingPathComponent("spike-docgroup-check", isDirectory: true)
            var tempDirResult = "<unavailable>"
            do {
                let tmp = try manager.temporaryDirectoryURL()
                tempDirResult = tmp.path
            } catch {
                tempDirResult = "error: \(error.localizedDescription)"
            }
            do {
                try FileManager.default.createDirectory(at: probeDir, withIntermediateDirectories: true)
                let probeFile = probeDir.appendingPathComponent("cli.txt")
                try Data("ok".utf8).write(to: probeFile, options: .atomic)
                let readBack = try String(contentsOf: probeFile, encoding: .utf8)
                try? FileManager.default.removeItem(at: probeDir)
                let res = SpikeProbeResult(
                    probe: "cli-documentGroup",
                    actor: "cli",
                    status: readBack == "ok" ? .pass : .fail,
                    detail: "CLI accessed NSExtensionFileProviderDocumentGroup App Group container cleanly",
                    metadata: [
                        "documentGroupID": config.appGroupID,
                        "documentGroupPath": docGroupURL.path,
                        "temporaryDirectoryURL": tempDirResult,
                    ]
                )
                print(SpikeJSON.encode(res))
                return 0
            } catch {
                let res = SpikeProbeResult(
                    probe: "cli-documentGroup",
                    actor: "cli",
                    status: .fail,
                    detail: "Failed to access documentGroup container: \(error.localizedDescription)",
                    metadata: [
                        "documentGroupID": config.appGroupID,
                        "documentGroupPath": docGroupURL.path,
                        "temporaryDirectoryURL": tempDirResult,
                    ]
                )
                print(SpikeJSON.encode(res))
                return 1
            }

        case "stabilize":
            guard let manager = NSFileProviderManager(for: domain) else {
                let res = SpikeProbeResult(probe: "cli-stabilize", actor: "cli", status: .fail, detail: "NSFileProviderManager(for:) returned nil")
                print(SpikeJSON.encode(res))
                return 1
            }
            do {
                try await manager.waitForStabilization()
                let res = SpikeProbeResult(probe: "cli-stabilize", actor: "cli", status: .pass, detail: "waitForStabilization() completed")
                print(SpikeJSON.encode(res))
                return 0
            } catch {
                let nsErr = error as NSError
                let res = SpikeProbeResult(probe: "cli-stabilize", actor: "cli", status: .fail, detail: "\(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)")
                print(SpikeJSON.encode(res))
                return 1
            }

        case "materialized":
            guard let manager = NSFileProviderManager(for: domain) else {
                let res = SpikeProbeResult(probe: "cli-materialized", actor: "cli", status: .fail, detail: "NSFileProviderManager(for:) returned nil")
                print(SpikeJSON.encode(res))
                return 1
            }
            do {
                let enumerator = manager.enumeratorForMaterializedItems()
                let entries: [CLIMaterializedCollector.Entry] = try await withCheckedThrowingContinuation { continuation in
                    let collector = CLIMaterializedCollector(continuation: continuation)
                    enumerator.enumerateItems(for: collector, startingAt: NSFileProviderPage(Data()))
                }
                let res = SpikeProbeResult(
                    probe: "cli-materialized",
                    actor: "cli",
                    status: .pass,
                    detail: "Enumerated \(entries.count) materialized item(s)",
                    metadata: ["items": SpikeJSON.encode(entries, pretty: false)]
                )
                print(SpikeJSON.encode(res))
                return 0
            } catch {
                let nsErr = error as NSError
                let res = SpikeProbeResult(probe: "cli-materialized", actor: "cli", status: .fail, detail: "\(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)")
                print(SpikeJSON.encode(res))
                return 1
            }

        case "remove":
            let modeStr = flagValue("--mode") ?? "removeAll"
            let mode: NSFileProviderManager.DomainRemovalMode =
                (modeStr == "preserveDirtyUserData") ? .preserveDirtyUserData : .removeAll
            do {
                let preserved = try await NSFileProviderManager.remove(domain, mode: mode)
                let res = SpikeProbeResult(
                    probe: "cli-domain-remove",
                    actor: "cli",
                    status: .pass,
                    detail: "CLI removed domain (\(modeStr))",
                    metadata: ["preservedLocation": preserved?.path ?? "<nil>"]
                )
                print(SpikeJSON.encode(res))
                return 0
            } catch {
                let nsErr = error as NSError
                let res = SpikeProbeResult(probe: "cli-domain-remove", actor: "cli", status: .fail, detail: "\(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)")
                print(SpikeJSON.encode(res))
                return 1
            }

        default:
            fputs("Unknown domain subcommand: \(sub)\n", stderr)
            return 2
        }

    case "xpc":
        let sub = args.count > 1 ? args[1] : "ping"
        do {
            switch sub {
            case "ping":
                let out = try await invokeXPC(domain: domain, serviceName: config.xpcServiceName) { proxy, done in
                    proxy.ping(reply: done)
                }
                print(out)
                return jsonStatusExitCode(out)

            case "appgroup":
                let nonce = flagValue("--nonce") ?? UUID().uuidString
                let out = try await invokeXPC(domain: domain, serviceName: config.xpcServiceName) { proxy, done in
                    proxy.probeAppGroup(nonce: nonce, reply: done)
                }
                print(out)
                return jsonStatusExitCode(out)

            case "keychain":
                let writeNonce = flagValue("--write-nonce")
                let expectedValue = flagValue("--expect-value")
                let out = try await invokeXPC(domain: domain, serviceName: config.xpcServiceName) { proxy, done in
                    proxy.probeKeychain(writeNonce: writeNonce, reply: done)
                }
                if let expectedValue,
                   let decoded = try? JSONDecoder().decode(KeychainProbeResult.self, from: Data(out.utf8)) {
                    let matched = (decoded.status == .pass && decoded.value == expectedValue)
                    if !matched {
                        let mismatch = KeychainProbeResult(
                            status: .fail,
                            operation: decoded.operation,
                            actor: decoded.actor,
                            accessGroup: decoded.accessGroup,
                            classification: decoded.classification,
                            value: decoded.value,
                            detail: "Keychain value mismatch in .appex: expected '\(expectedValue)', got '\(decoded.value ?? "<nil>")'"
                        )
                        print(SpikeJSON.encode(mismatch))
                        return 1
                    }
                }
                print(out)
                return jsonStatusExitCode(out)

            case "ats":
                let v4 = try EphemeralLoopbackHTTPServer(family: .ipv4)
                let v6 = try EphemeralLoopbackHTTPServer(family: .ipv6)
                defer {
                    v4.stop()
                    v6.stop()
                }
                let out = try await invokeXPC(domain: domain, serviceName: config.xpcServiceName) { proxy, done in
                    proxy.probeLoopbackATS(ipv4URL: v4.url.absoluteString, ipv6URL: v6.url.absoluteString, reply: done)
                }
                print(out)
                return jsonStatusExitCode(out)

            case "wake-app":
                let mode = flagValue("--mode") ?? "urlScheme"
                let timeout = Double(flagValue("--timeout") ?? "10") ?? 10
                let wasClosedBeforeWake = NSRunningApplication.runningApplications(withBundleIdentifier: config.appBundleID).isEmpty
                let out = try await invokeXPC(domain: domain, serviceName: config.xpcServiceName) { proxy, done in
                    proxy.probeWakeCompanionApp(mode: mode, reply: done)
                }
                if let decoded = try? JSONDecoder().decode(SpikeProbeResult.self, from: Data(out.utf8)),
                   decoded.status == .pass,
                   let nonce = decoded.metadata["nonce"],
                   let container = AppGroupProbe.resolveContainerURL(appGroupID: config.appGroupID) {
                    let receiptURL = container
                        .appendingPathComponent("spike-state", isDirectory: true)
                        .appendingPathComponent("wake-receipt-\(nonce).json")
                    let gotReceipt = waitForFileCreation(at: receiptURL, timeoutSeconds: timeout)
                    var meta = decoded.metadata
                    meta["wasClosedBeforeWake"] = String(wasClosedBeforeWake)
                    meta["wakeReceiptObserved"] = String(gotReceipt)
                    if gotReceipt, let receiptText = try? String(contentsOf: receiptURL, encoding: .utf8) {
                        meta["wakeReceipt"] = receiptText
                        try? FileManager.default.removeItem(at: receiptURL)
                    }
                    let ok = wasClosedBeforeWake && gotReceipt
                    let combined = SpikeProbeResult(
                        probe: decoded.probe,
                        actor: decoded.actor,
                        status: ok ? .pass : .fail,
                        detail: ok
                            ? "\(decoded.detail); companion .app was closed before wake and wrote wake receipt"
                            : "\(decoded.detail); wasClosedBeforeWake=\(wasClosedBeforeWake), wakeReceiptObserved=\(gotReceipt)",
                        metadata: meta
                    )
                    print(SpikeJSON.encode(combined))
                    return ok ? 0 : 1
                }
                print(out)
                return 1

            case "self-disconnect":
                let out = try await invokeXPC(domain: domain, serviceName: config.xpcServiceName) { proxy, done in
                    proxy.probeSelfDisconnect(reason: "Outpost Drive Spike Disconnect Probe", reply: done)
                }
                print(out)
                return jsonStatusExitCode(out)

            case "self-remove":
                let mode = flagValue("--mode") ?? "removeAll"
                let out = try await invokeXPC(domain: domain, serviceName: config.xpcServiceName) { proxy, done in
                    proxy.probeSelfRemove(mode: mode, reply: done)
                }
                print(out)
                return jsonStatusExitCode(out)

            case "fallback-token":
                let expectedValue = flagValue("--expect-value")
                let out = try await invokeXPC(domain: domain, serviceName: config.xpcServiceName) { proxy, done in
                    proxy.fetchFallbackToken(reply: done)
                }
                if let expectedValue,
                   let decoded = try? JSONDecoder().decode(SpikeProbeResult.self, from: Data(out.utf8)) {
                    let got = decoded.metadata["token"] ?? ""
                    let ok = (decoded.status == .pass && got == expectedValue)
                    let checked = SpikeProbeResult(
                        probe: decoded.probe,
                        actor: decoded.actor,
                        status: ok ? .pass : .fail,
                        detail: ok
                            ? decoded.detail
                            : "Fallback token mismatch: expected '\(expectedValue)', got '\(got)'",
                        metadata: decoded.metadata
                    )
                    print(SpikeJSON.encode(checked))
                    return ok ? 0 : 1
                }
                print(out)
                return jsonStatusExitCode(out)

            case "events":
                let out = try await invokeXPC(domain: domain, serviceName: config.xpcServiceName) { proxy, done in
                    proxy.listRecordedEvents(reply: done)
                }
                print(out)
                return 0

            default:
                fputs("Unknown xpc subcommand: \(sub)\n", stderr)
                return 2
            }
        } catch {
            let nsErr = error as NSError
            let res = SpikeProbeResult(
                probe: "xpc-\(sub)",
                actor: "cli",
                status: .fail,
                detail: "XPC failed: \(nsErr.domain)(\(nsErr.code)) \(nsErr.localizedDescription)"
            )
            print(SpikeJSON.encode(res))
            return 1
        }

    case "inspect":
        guard args.count > 1 else {
            fputs("Usage: outpost-drive inspect <path>\n", stderr)
            return 2
        }
        let targetURL = URL(fileURLWithPath: args[1])
        do {
            let snapshot = try ExtendedAttributeProbe.inspect(url: targetURL)
            var fpItemID = "<none>"
            var fpDomainID = "<none>"
            if let pair = try? await NSFileProviderManager.identifierForUserVisibleFile(at: targetURL) {
                fpItemID = pair.0.rawValue
                fpDomainID = pair.1.rawValue
            }
            let res = SpikeProbeResult(
                probe: "inspect",
                actor: "cli",
                status: .pass,
                detail: "Inspected file state and extended attributes",
                metadata: [
                    "fpItemID": fpItemID,
                    "fpDomainID": fpDomainID,
                    "snapshot": SpikeJSON.encode(snapshot, pretty: false),
                ]
            )
            print(SpikeJSON.encode(res))
            return 0
        } catch {
            let res = SpikeProbeResult(probe: "inspect", actor: "cli", status: .fail, detail: error.localizedDescription)
            print(SpikeJSON.encode(res))
            return 1
        }

    case "watch-event":
        let category = flagValue("--category") ?? "deleteItem"
        let timeout = Double(flagValue("--timeout") ?? "30") ?? 30
        guard let container = AppGroupProbe.resolveContainerURL(appGroupID: config.appGroupID) else {
            let res = SpikeProbeResult(probe: "watch-event", actor: "cli", status: .fail, detail: "App Group container unavailable")
            print(SpikeJSON.encode(res))
            return 1
        }
        if args.contains("--clear") {
            try? SpikeEventLog.clear(in: container)
        }
        if let event = SpikeEventLog.waitForCategory(in: container, category: category, timeoutSeconds: timeout) {
            let res = SpikeProbeResult(
                probe: "watch-event",
                actor: "cli",
                status: .pass,
                detail: "Observed event \(event.category) on item \(event.itemID ?? "<nil>"): \(event.detail)",
                metadata: ["event": SpikeJSON.encode(event, pretty: false)]
            )
            print(SpikeJSON.encode(res))
            return 0
        } else {
            let res = SpikeProbeResult(
                probe: "watch-event",
                actor: "cli",
                status: .fail,
                detail: "Timed out after \(Int(timeout))s waiting for event category \(category)"
            )
            print(SpikeJSON.encode(res))
            return 1
        }

    default:
        fputs("Unknown command: \(cmd)\n", stderr)
        return 2
    }
}

// MARK: - Self re-exec through resolved executable path when invoked via $PATH symlink
//
// Spike finding (#1346): when invoked via a raw $PATH symlink, macOS sets
// Bundle.main.bundleURL to the symlink's directory and Bundle.main.bundleIdentifier
// to nil, which breaks cold `NSFileProviderManager.add(domain)` with
// NSFileProviderErrorDomain(-2001). Re-execing the symlink-resolved Mach-O path
// in-place (guarded by OUTPOST_SPIKE_REEXECED=1, bypassable with --no-reexec for
// diagnostics) restores Bundle.main so every NSFileProviderManager API works
// through a plain `ln -s` $PATH symlink.
private func reexecIfInvokedViaSymlink() {
    let args = CommandLine.arguments
    guard !args.contains("--no-reexec"),
          ProcessInfo.processInfo.environment["OUTPOST_SPIKE_REEXECED"] != "1",
          Bundle.main.bundleIdentifier == nil,
          let resolvedPath = Bundle.main.executableURL?.resolvingSymlinksInPath().path,
          !resolvedPath.isEmpty else {
        return
    }
    setenv("OUTPOST_SPIKE_REEXECED", "1", 1)
    var cArgs: [UnsafeMutablePointer<CChar>?] = [strdup(resolvedPath)]
    for arg in args.dropFirst() {
        cArgs.append(strdup(arg))
    }
    cArgs.append(nil)
    execv(resolvedPath, &cArgs)
}

reexecIfInvokedViaSymlink()

let semaphore = DispatchSemaphore(value: 0)
nonisolated(unsafe) var code: Int32 = 0
Task.detached {
    code = await runCLI()
    semaphore.signal()
}
semaphore.wait()
exit(code)
