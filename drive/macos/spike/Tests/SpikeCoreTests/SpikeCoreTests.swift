import Foundation
import Security
import XCTest
@testable import SpikeCore

final class SpikeCoreTests: XCTestCase {
    func testSpikeIdentifiersDerivePrefixedBundlesAndTeamScopedGroups() throws {
        let config = SpikeConfig(teamID: "TEAM123456", appBundleID: "org.example.drive")
        XCTAssertEqual(config.appBundleID, "org.example.drive")
        XCTAssertEqual(config.extensionBundleID, "org.example.drive.file-provider")
        XCTAssertEqual(config.cliBundleID, "org.example.drive.cli")
        XCTAssertTrue(config.cliBundleID.hasPrefix(config.appBundleID + "."))
        XCTAssertTrue(config.extensionBundleID.hasPrefix(config.appBundleID + "."))
        XCTAssertEqual(config.appGroupID, "TEAM123456.org.example.drive")
        XCTAssertEqual(config.keychainAccessGroup, "TEAM123456.org.example.drive")
        XCTAssertEqual(config.xpcServiceName, "org.example.drive.control")
    }

    func testDataProtectionKeychainQueryUsesRequiredMacOSAttributes() {
        let query = DataProtectionKeychainProbe.makeQuery(
            service: "com.tumbleweedlabs.outpost.drive.spike.probe",
            account: "shared-token",
            accessGroup: "89YC3TME7T.com.tumbleweedlabs.outpost.drive.spike"
        )
        XCTAssertEqual(query[kSecClass as String] as? String, kSecClassGenericPassword as String)
        XCTAssertEqual(query[kSecAttrService as String] as? String, "com.tumbleweedlabs.outpost.drive.spike.probe")
        XCTAssertEqual(query[kSecAttrAccount as String] as? String, "shared-token")
        XCTAssertEqual(query[kSecAttrAccessGroup as String] as? String, "89YC3TME7T.com.tumbleweedlabs.outpost.drive.spike")
        XCTAssertEqual(query[kSecUseDataProtectionKeychain as String] as? Bool, true)
        XCTAssertEqual(
            query[kSecAttrAccessible as String] as? String,
            kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String
        )
        XCTAssertEqual(query[kSecAttrSynchronizable as String] as? Bool, false)
    }

    func testDataProtectionKeychainErrorClassificationSurfacesMissingEntitlement() {
        let missing = DataProtectionKeychainProbe.classifyStatus(errSecMissingEntitlement)
        XCTAssertEqual(missing.kind, .missingEntitlement)
        XCTAssertEqual(missing.osStatus, errSecMissingEntitlement)

        let success = DataProtectionKeychainProbe.classifyStatus(errSecSuccess)
        XCTAssertEqual(success.kind, .success)

        let notFound = DataProtectionKeychainProbe.classifyStatus(errSecItemNotFound)
        XCTAssertEqual(notFound.kind, .itemNotFound)
    }

    func testAppGroupProbeRoundTripAndBackupExclusion() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("outpost-spike-appgroup-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let writeResult = AppGroupProbe.writeMarker(
            in: tempDir,
            actor: "cli",
            nonce: "nonce-123"
        )
        XCTAssertEqual(writeResult.status, .pass)
        XCTAssertEqual(writeResult.actor, "cli")
        XCTAssertEqual(writeResult.nonce, "nonce-123")
        XCTAssertTrue(writeResult.excludedFromBackup)

        let readResult = AppGroupProbe.readMarkers(in: tempDir)
        XCTAssertEqual(readResult.status, .pass)
        XCTAssertEqual(readResult.markers["cli"], "nonce-123")
    }

    func testLoopbackATSProbeSupportsIPv4AndIPv6WithoutSleep() async throws {
        let ipv4 = await LoopbackATSProbe.probe(family: .ipv4)
        XCTAssertEqual(ipv4.status, .pass, "IPv4 loopback probe failed: \(ipv4.detail)")
        XCTAssertEqual(ipv4.httpStatus, 200)
        XCTAssertTrue(ipv4.url.hasPrefix("http://127.0.0.1:"))

        let ipv6 = await LoopbackATSProbe.probe(family: .ipv6)
        XCTAssertEqual(ipv6.status, .pass, "IPv6 loopback probe failed: \(ipv6.detail)")
        XCTAssertEqual(ipv6.httpStatus, 200)
        XCTAssertTrue(ipv6.url.hasPrefix("http://[::1]:"))
    }

    func testExtendedAttributeProbeReadsCustomXattrsAndMaterializedState() throws {
        let tempFile = FileManager.default.temporaryDirectory
            .appendingPathComponent("outpost-spike-xattr-\(UUID().uuidString).txt")
        try Data("hello outpost drive spike".utf8).write(to: tempFile)
        defer { try? FileManager.default.removeItem(at: tempFile) }

        let attrName = "com.tumbleweedlabs.outpost.spike.test"
        let attrValue = Array("pinned".utf8)
        let rc = attrValue.withUnsafeBytes { bytes in
            setxattr(tempFile.path, attrName, bytes.baseAddress, bytes.count, 0, 0)
        }
        XCTAssertEqual(rc, 0)

        let snapshot = try ExtendedAttributeProbe.inspect(url: tempFile)
        XCTAssertFalse(snapshot.isDataless)
        XCTAssertEqual(snapshot.logicalSize, 25)
        XCTAssertTrue(snapshot.allocatedBytes > 0)
        XCTAssertEqual(snapshot.extendedAttributes[attrName], "pinned")
    }

    func testEventLogRecordsMultipleEventsFiltersAndWakesDirectoryWatcherImmediately() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("outpost-spike-log-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        // Write an unrelated first event so the events directory already exists
        // before the watcher arms (reproducing the exact condition where appending
        // to a single file would fail to wake a directory DispatchSource).
        try SpikeEventLog.append(
            in: tempDir,
            event: SpikeEvent(actor: "appex", category: "init", itemID: nil, detail: "started")
        )

        let watcherArmed = DispatchSemaphore(value: 0)
        let start = Date()

        DispatchQueue.global(qos: .userInitiated).async {
            // Wait until the watcher thread enters waitForCategory (signaled right before call)
            watcherArmed.wait()
            try? SpikeEventLog.append(
                in: tempDir,
                event: SpikeEvent(
                    actor: "appex",
                    category: "deleteItem",
                    itemID: "item-42",
                    detail: "supportsSyncingTrash=false invoked deleteItem"
                )
            )
        }

        watcherArmed.signal()
        let observed = SpikeEventLog.waitForCategory(
            in: tempDir,
            category: "deleteItem",
            timeoutSeconds: 10
        )
        let elapsed = Date().timeIntervalSince(start)

        XCTAssertNotNil(observed)
        XCTAssertEqual(observed?.actor, "appex")
        XCTAssertEqual(observed?.category, "deleteItem")
        XCTAssertEqual(observed?.itemID, "item-42")
        // Must wake via kernel event immediately, not by waiting out the 10s timeout.
        XCTAssertLessThan(elapsed, 5.0, "Event watcher waited \(elapsed)s instead of waking immediately")

        let all = SpikeEventLog.readAll(in: tempDir)
        XCTAssertEqual(all.count, 2)
        XCTAssertEqual(SpikeEventLog.read(in: tempDir, category: "init").count, 1)
        XCTAssertEqual(SpikeEventLog.read(in: tempDir, category: "deleteItem").count, 1)
    }

    func testCheckedInInfoPlistsAndEntitlementTemplatesAreValidAndComplete() throws {
        let testFileURL = URL(fileURLWithPath: #filePath)
        let spikeRoot = testFileURL
            .deletingLastPathComponent() // SpikeCoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // spike

        let plistFiles = [
            "Resources/App-Info.plist",
            "Resources/Extension-Info.plist",
            "Resources/CLI-Info.plist",
            "Resources/Entitlements/SpikeApp.entitlements",
            "Resources/Entitlements/SpikeApp.profile.entitlements",
            "Resources/Entitlements/SpikeApp.testing.entitlements",
            "Resources/Entitlements/SpikeExtension.entitlements",
            "Resources/Entitlements/SpikeExtension.profile.entitlements",
            "Resources/Entitlements/SpikeCLI.entitlements",
            "Resources/Entitlements/SpikeCLI.profile.entitlements",
        ]

        for relPath in plistFiles {
            let url = spikeRoot.appendingPathComponent(relPath)
            let data = try Data(contentsOf: url)
            let parsed = try PropertyListSerialization.propertyList(from: data, format: nil)
            XCTAssertNotNil(parsed as? [String: Any], "\(relPath) must parse as a plist dictionary")
        }

        let extData = try Data(contentsOf: spikeRoot.appendingPathComponent("Resources/Extension-Info.plist"))
        let extDict = try XCTUnwrap(PropertyListSerialization.propertyList(from: extData, format: nil) as? [String: Any])
        let nsExt = try XCTUnwrap(extDict["NSExtension"] as? [String: Any])
        XCTAssertEqual(nsExt["NSExtensionPointIdentifier"] as? String, "com.apple.fileprovider-nonui")
        XCTAssertEqual(nsExt["NSExtensionFileProviderDocumentGroup"] as? String, "__TEAM_ID__.__APP_BUNDLE_ID__")

        let cliData = try Data(contentsOf: spikeRoot.appendingPathComponent("Resources/CLI-Info.plist"))
        let cliDict = try XCTUnwrap(PropertyListSerialization.propertyList(from: cliData, format: nil) as? [String: Any])
        XCTAssertEqual(cliDict["CFBundleIdentifier"] as? String, "__APP_BUNDLE_ID__.cli")

        for entPath in [
            "Resources/Entitlements/SpikeApp.profile.entitlements",
            "Resources/Entitlements/SpikeApp.testing.entitlements",
            "Resources/Entitlements/SpikeExtension.profile.entitlements",
            "Resources/Entitlements/SpikeCLI.profile.entitlements",
        ] {
            let data = try Data(contentsOf: spikeRoot.appendingPathComponent(entPath))
            let dict = try XCTUnwrap(PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any])
            XCTAssertEqual(dict["com.apple.security.application-groups"] as? [String], ["__TEAM_ID__.__APP_BUNDLE_ID__"])
            XCTAssertEqual(dict["keychain-access-groups"] as? [String], ["__TEAM_ID__.__APP_BUNDLE_ID__"])
        }

        let testingData = try Data(contentsOf: spikeRoot.appendingPathComponent("Resources/Entitlements/SpikeApp.testing.entitlements"))
        let testingDict = try XCTUnwrap(PropertyListSerialization.propertyList(from: testingData, format: nil) as? [String: Any])
        XCTAssertEqual(testingDict["com.apple.developer.fileprovider.testing-mode"] as? Bool, true)
    }
}
