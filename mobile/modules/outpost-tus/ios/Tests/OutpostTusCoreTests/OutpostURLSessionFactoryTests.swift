import Foundation
import Security
import XCTest
@testable import OutpostTusCore

final class OutpostURLSessionFactoryTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-tls-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  private func syncGET(session: URLSession, url: URL) -> Result<(Int, Data), Error> {
    let sem = DispatchSemaphore(value: 0)
    var outcome: Result<(Int, Data), Error> = .failure(URLError(.unknown))
    let task = session.dataTask(with: url) { data, response, error in
      if let error {
        outcome = .failure(error)
      } else if let http = response as? HTTPURLResponse {
        outcome = .success((http.statusCode, data ?? Data()))
      } else {
        outcome = .failure(URLError(.badServerResponse))
      }
      sem.signal()
    }
    task.resume()
    let waitResult = sem.wait(timeout: .now() + 10.0)
    XCTAssertEqual(waitResult, .success, "syncGET timed out waiting for response from \(url)")
    return outcome
  }

  private func assertTLSRejected(
    _ result: Result<(Int, Data), Error>,
    trustDelegate: OutpostTLSTrustSessionDelegate?,
    host: String,
    port: Int,
    serverRequests: Int,
    context: String
  ) {
    XCTAssertEqual(serverRequests, 0, "\(context): server handler must never execute after TLS rejection")
    switch result {
    case .success(let (status, _)):
      XCTFail("\(context): expected TLS rejection, got HTTP \(status)")
    case .failure(let error):
      let urlError = error as? URLError
      XCTAssertNotEqual(urlError?.code, .timedOut, "\(context): failed with timeout instead of TLS rejection")
      if let trustDelegate {
        // Session-level custom-CA delegate records a typed URLError(.serverCertificateUntrusted)
        // when cancelling the challenge so callers never mistake TLS rejection for user cancellation.
        let recorded = trustDelegate.consumeTrustFailure(forHost: host, port: port) as? URLError
        XCTAssertEqual(
          recorded?.code,
          .serverCertificateUntrusted,
          "\(context): expected recorded serverCertificateUntrusted failure, got \(String(describing: recorded)) (raw error: \(error))"
        )
      } else {
        let tlsCodes: Set<URLError.Code> = [
          .serverCertificateUntrusted,
          .serverCertificateHasUnknownRoot,
          .secureConnectionFailed,
          .serverCertificateHasBadDate,
          .serverCertificateNotYetValid,
        ]
        XCTAssertTrue(
          urlError.map { tlsCodes.contains($0.code) } ?? false,
          "\(context): expected system TLS error, got \(error)"
        )
      }
    }
  }

  func testPEMConfigurationParsesValidSingleAndMultiCertBundlesAndRejectsInvalidInput() throws {
    let caA = try EphemeralTLSFixture.generateCAAndLeaf(in: tempDir, prefix: "parse-a")
    let caB = try EphemeralTLSFixture.generateCAAndLeaf(in: tempDir, prefix: "parse-b")

    let single = try OutpostTLSTrustConfiguration(pemString: caA.ca.caPEM)
    XCTAssertEqual(single.additionalAnchorCertificatesDER.count, 1)
    XCTAssertTrue(single.hasCustomAnchors)

    let bundlePEM = caA.ca.caPEM + "\n" + caB.ca.caPEM
    let multi = try OutpostTLSTrustConfiguration(pemString: bundlePEM)
    XCTAssertEqual(multi.additionalAnchorCertificatesDER.count, 2)

    let pemURL = tempDir.appendingPathComponent("ca-bundle.pem")
    try bundlePEM.write(to: pemURL, atomically: true, encoding: .utf8)
    let fromFile = try OutpostTLSTrustConfiguration(pemFileURL: pemURL)
    XCTAssertEqual(fromFile, multi)

    XCTAssertThrowsError(try OutpostTLSTrustConfiguration(pemString: ""))
    XCTAssertThrowsError(try OutpostTLSTrustConfiguration(pemString: "not a certificate"))
    XCTAssertThrowsError(try OutpostTLSTrustConfiguration(pemString: """
    -----BEGIN CERTIFICATE-----
    !!!not-valid-base64!!!
    -----END CERTIFICATE-----
    """))
  }

  func testCustomCADelegateAcceptsPinnedSelfSignedAndCASignedCertsAndRejectsUntrustedAndWrongHost() throws {
    let trustedPair = try EphemeralTLSFixture.generateCAAndLeaf(
      in: tempDir,
      prefix: "trusted",
      leafSAN: "IP:127.0.0.1,DNS:localhost",
      caSAN: "IP:127.0.0.1,DNS:localhost"
    )
    let untrustedPair = try EphemeralTLSFixture.generateCAAndLeaf(
      in: tempDir,
      prefix: "untrusted",
      leafSAN: "IP:127.0.0.1,DNS:localhost"
    )
    let wrongHostPair = try EphemeralTLSFixture.generateCAAndLeaf(
      in: tempDir,
      prefix: "wronghost",
      leafSAN: "DNS:wrong.example.test"
    )

    let trustConfig = try OutpostTLSTrustConfiguration(pemString: trustedPair.ca.caPEM)
    let pinnedFactory = OutpostURLSessionFactory(trustConfiguration: trustConfig)
    let systemOnlyFactory = OutpostURLSessionFactory(trustConfiguration: .systemDefault)

    // 1. Accepts leaf certificate signed by pinned custom PEM CA.
    let caSignedServer = try LocalHTTPTestServer(tlsIdentity: trustedPair.leaf.serverIdentity) { _ in
      .simple(status: 200, body: Data("ok-ca-signed".utf8))
    }
    defer { caSignedServer.stop() }

    let pinnedDelegate = pinnedFactory.makeTrustDelegate()
    let pinnedSession = pinnedFactory.makeSession(
      options: OutpostURLSessionOptions(timeoutIntervalForRequest: 5, timeoutIntervalForResource: 10),
      delegate: pinnedDelegate,
      delegateQueue: nil
    )
    defer { pinnedSession.invalidateAndCancel() }

    let leafRes = syncGET(session: pinnedSession, url: URL(string: "\(caSignedServer.baseURLString)/ping")!)
    switch leafRes {
    case .success(let (status, body)):
      XCTAssertEqual(status, 200)
      XCTAssertEqual(String(data: body, encoding: .utf8), "ok-ca-signed")
    case .failure(let error):
      XCTFail("Expected pinned custom CA leaf cert to succeed, got error: \(error)")
    }

    // 2. Accepts pinned self-signed PEM CA certificate directly.
    let selfSignedServer = try LocalHTTPTestServer(tlsIdentity: trustedPair.ca.serverIdentity) { _ in
      .simple(status: 200, body: Data("ok-self-signed".utf8))
    }
    defer { selfSignedServer.stop() }

    let selfSignedRes = syncGET(session: pinnedSession, url: URL(string: "\(selfSignedServer.baseURLString)/ping")!)
    switch selfSignedRes {
    case .success(let (status, body)):
      XCTAssertEqual(status, 200)
      XCTAssertEqual(String(data: body, encoding: .utf8), "ok-self-signed")
    case .failure(let error):
      XCTFail("Expected pinned self-signed PEM CA cert to succeed, got error: \(error)")
    }

    // 3. System-only factory (no custom CA) rejects the custom-CA server with a real TLS error.
    let counterLock = NSLock()
    var systemRejectedHits = 0
    let systemRejectedServer = try LocalHTTPTestServer(tlsIdentity: trustedPair.leaf.serverIdentity) { _ in
      counterLock.lock()
      systemRejectedHits += 1
      counterLock.unlock()
      return .simple(status: 200, body: Data("should-never-reach".utf8))
    }
    defer { systemRejectedServer.stop() }

    let systemSession = systemOnlyFactory.makeSession(options: OutpostURLSessionOptions(timeoutIntervalForRequest: 5, timeoutIntervalForResource: 10))
    defer { systemSession.invalidateAndCancel() }

    let systemRes = syncGET(session: systemSession, url: URL(string: "\(systemRejectedServer.baseURLString)/ping")!)
    counterLock.lock()
    let sysHits = systemRejectedHits
    counterLock.unlock()
    assertTLSRejected(
      systemRes,
      trustDelegate: nil,
      host: "127.0.0.1",
      port: Int(systemRejectedServer.port),
      serverRequests: sysHits,
      context: "System-only URLSession vs custom-CA server"
    )

    // 4. Pinned factory rejects a certificate signed by an unrelated untrusted CA.
    var untrustedHits = 0
    let untrustedServer = try LocalHTTPTestServer(tlsIdentity: untrustedPair.leaf.serverIdentity) { _ in
      counterLock.lock()
      untrustedHits += 1
      counterLock.unlock()
      return .simple(status: 200, body: Data("should-not-trust".utf8))
    }
    defer { untrustedServer.stop() }

    let untrustedRes = syncGET(session: pinnedSession, url: URL(string: "\(untrustedServer.baseURLString)/ping")!)
    counterLock.lock()
    let untHits = untrustedHits
    counterLock.unlock()
    assertTLSRejected(
      untrustedRes,
      trustDelegate: pinnedDelegate,
      host: "127.0.0.1",
      port: Int(untrustedServer.port),
      serverRequests: untHits,
      context: "Pinned custom-CA delegate vs untrusted CA"
    )

    // 5. Pinned factory rejects wrong-host certificate even when signed by a pinned CA.
    let wrongHostConfig = try OutpostTLSTrustConfiguration(pemString: wrongHostPair.ca.caPEM)
    let wrongHostFactory = OutpostURLSessionFactory(trustConfiguration: wrongHostConfig)
    let wrongHostDelegate = wrongHostFactory.makeTrustDelegate()
    let wrongHostSession = wrongHostFactory.makeSession(
      options: OutpostURLSessionOptions(timeoutIntervalForRequest: 5, timeoutIntervalForResource: 10),
      delegate: wrongHostDelegate,
      delegateQueue: nil
    )
    defer { wrongHostSession.invalidateAndCancel() }

    var wrongHostHits = 0
    let wrongHostServer = try LocalHTTPTestServer(tlsIdentity: wrongHostPair.leaf.serverIdentity) { _ in
      counterLock.lock()
      wrongHostHits += 1
      counterLock.unlock()
      return .simple(status: 200, body: Data("wrong-host".utf8))
    }
    defer { wrongHostServer.stop() }

    let wrongHostRes = syncGET(session: wrongHostSession, url: URL(string: "\(wrongHostServer.baseURLString)/ping")!)
    counterLock.lock()
    let wrongHits = wrongHostHits
    counterLock.unlock()
    assertTLSRejected(
      wrongHostRes,
      trustDelegate: wrongHostDelegate,
      host: "127.0.0.1",
      port: Int(wrongHostServer.port),
      serverRequests: wrongHits,
      context: "Pinned custom-CA delegate vs wrong-host SAN"
    )

    // 6. ADR-0002 loopback plain http:// (IPv4 and IPv6 [::1]) continues working cleanly.
    let http4Server = try LocalHTTPTestServer(ipv6: false) { _ in
      .simple(status: 200, body: Data("ok-http4".utf8))
    }
    defer { http4Server.stop() }
    let http4Res = syncGET(session: pinnedSession, url: URL(string: "\(http4Server.baseURLString)/ping")!)
    if case .success(let (status, body)) = http4Res {
      XCTAssertEqual(status, 200)
      XCTAssertEqual(String(data: body, encoding: .utf8), "ok-http4")
    } else {
      XCTFail("Loopback http://127.0.0.1 failed: \(http4Res)")
    }

    let http6Server = try LocalHTTPTestServer(ipv6: true) { _ in
      .simple(status: 200, body: Data("ok-http6".utf8))
    }
    defer { http6Server.stop() }
    let http6Res = syncGET(session: pinnedSession, url: URL(string: "\(http6Server.baseURLString)/ping")!)
    if case .success(let (status, body)) = http6Res {
      XCTAssertEqual(status, 200)
      XCTAssertEqual(String(data: body, encoding: .utf8), "ok-http6")
    } else {
      XCTFail("Loopback http://[::1] failed: \(http6Res)")
    }
  }

  func testCustomCADelegateKeepsOSRootStoreValidAlongsidePinnedCA() throws {
    let customPair = try EphemeralTLSFixture.generateCAAndLeaf(in: tempDir, prefix: "os-roots")
    let trustConfig = try OutpostTLSTrustConfiguration(pemString: customPair.ca.caPEM)
    let delegate = OutpostTLSTrustSessionDelegate(trustConfiguration: trustConfig)

    // Obtain a real system root CA from macOS's OS trust store and confirm that after
    // our delegate configures custom anchors (`SecTrustSetAnchorCertificates` paired with
    // `SecTrustSetAnchorCertificatesOnly(trust, false)`), the OS root remains trusted!
    var osAnchorsCF: CFArray?
    let copyStatus = SecTrustCopyAnchorCertificates(&osAnchorsCF)
    XCTAssertEqual(copyStatus, errSecSuccess)
    let osAnchors = (osAnchorsCF as? [SecCertificate]) ?? []
    XCTAssertFalse(osAnchors.isEmpty, "Expected OS root anchor certificates on macOS")

    // Find a currently valid OS root certificate (baseline OS trust succeeds).
    var validOSRoot: SecCertificate?
    for cert in osAnchors {
      var baselineTrust: SecTrust?
      guard SecTrustCreateWithCertificates([cert] as CFArray, SecPolicyCreateBasicX509(), &baselineTrust) == errSecSuccess,
            let trust = baselineTrust else { continue }
      var err: CFError?
      if SecTrustEvaluateWithError(trust, &err) {
        validOSRoot = cert
        break
      }
    }
    let osRoot = try XCTUnwrap(validOSRoot, "Expected at least one currently valid OS root certificate")

    // With our delegate's `applyTrustAnchors` (custom CA + SecTrustSetAnchorCertificatesOnly(_, false)),
    // the OS root MUST remain trusted!
    var withDelegateTrust: SecTrust?
    XCTAssertEqual(
      SecTrustCreateWithCertificates([osRoot] as CFArray, SecPolicyCreateBasicX509(), &withDelegateTrust),
      errSecSuccess
    )
    let trustWithDelegate = try XCTUnwrap(withDelegateTrust)
    XCTAssertEqual(delegate.applyTrustAnchors(to: trustWithDelegate), errSecSuccess)
    var evalError: CFError?
    XCTAssertTrue(
      SecTrustEvaluateWithError(trustWithDelegate, &evalError),
      "OS root certificate must remain trusted alongside custom CA (error: \(String(describing: evalError)))"
    )

    // Contrast: if `SecTrustSetAnchorCertificatesOnly(trust, true)` were mistakenly used,
    // evaluating that same OS root against our custom CA would FAIL.
    var customOnlyTrust: SecTrust?
    XCTAssertEqual(
      SecTrustCreateWithCertificates([osRoot] as CFArray, SecPolicyCreateBasicX509(), &customOnlyTrust),
      errSecSuccess
    )
    let trustCustomOnly = try XCTUnwrap(customOnlyTrust)
    XCTAssertEqual(
      SecTrustSetAnchorCertificates(trustCustomOnly, trustConfig.makeSecCertificates() as CFArray),
      errSecSuccess
    )
    XCTAssertEqual(SecTrustSetAnchorCertificatesOnly(trustCustomOnly, true), errSecSuccess)
    XCTAssertFalse(
      SecTrustEvaluateWithError(trustCustomOnly, nil),
      "Sanity check: custom-anchors-only mode rejects OS root not in custom list"
    )
  }
}
