import Foundation
import XCTest
@testable import OutpostBuildProvenanceCore

final class OutpostBuildProvenanceCoreTests: XCTestCase {
  func testReadsAndNormalizesNativeGitShaAndBuildChannelFromInfoDictionary() {
    let info: [String: Any] = [
      OutpostBuildProvenanceConstants.nativeGitShaPlistKey: "  0012345ABCDEF  ",
      OutpostBuildProvenanceConstants.buildChannelPlistKey: "  DOGFOOD ",
    ]

    let provenance = OutpostBuildProvenanceCore.read(from: info)
    XCTAssertEqual(provenance.nativeGitSha, "0012345abcdef")
    XCTAssertEqual(provenance.buildChannel, .dogfood)

    let dict = provenance.toDictionary()
    XCTAssertEqual(dict["nativeGitSha"] as? String, "0012345abcdef")
    XCTAssertEqual(dict["buildChannel"] as? String, "dogfood")
  }

  func testReturnsNilFieldsWhenMetadataIsMissingBlankOrMalformed() {
    let empty = OutpostBuildProvenanceCore.read(from: nil)
    XCTAssertNil(empty.nativeGitSha)
    XCTAssertNil(empty.buildChannel)

    let malformed: [String: Any] = [
      OutpostBuildProvenanceConstants.nativeGitShaPlistKey: "not-a-hex-sha!",
      OutpostBuildProvenanceConstants.buildChannelPlistKey: "staging",
    ]
    let parsedMalformed = OutpostBuildProvenanceCore.read(from: malformed)
    XCTAssertNil(parsedMalformed.nativeGitSha)
    XCTAssertNil(parsedMalformed.buildChannel)

    let tooShort: [String: Any] = [
      OutpostBuildProvenanceConstants.nativeGitShaPlistKey: "abc123",
      OutpostBuildProvenanceConstants.buildChannelPlistKey: "release",
    ]
    let parsedShort = OutpostBuildProvenanceCore.read(from: tooShort)
    XCTAssertNil(parsedShort.nativeGitSha)
    XCTAssertEqual(parsedShort.buildChannel, .release)
  }

  func testKeepsReturningNativeShaAWhenOtaManifestCarriesShaB() {
    let nativeBinaryInfoPlist: [String: Any] = [
      OutpostBuildProvenanceConstants.nativeGitShaPlistKey: "aaaaaaa1111111",
      OutpostBuildProvenanceConstants.buildChannelPlistKey: "dogfood",
      // Even if unrelated manifest/update dictionaries are present elsewhere in memory,
      // OutpostBuildProvenanceCore reads strictly from the immutable native Info.plist keys.
      "EXUpdatesManifest": [
        "extra": [
          "expoClient": [
            "extra": [
              "outpostBuild": [
                "gitSha": "bbbbbbb2222222",
                "channel": "dogfood",
              ],
            ],
          ],
        ],
      ],
    ]

    let provenance = OutpostBuildProvenanceCore.read(from: nativeBinaryInfoPlist)
    XCTAssertEqual(provenance.nativeGitSha, "aaaaaaa1111111")
    XCTAssertEqual(provenance.buildChannel, .dogfood)
  }
}
