package com.tumbleweedlabs.outpost.buildprovenance

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class OutpostBuildProvenanceCoreTest {
  @Test
  fun readsAndNormalizesNativeGitShaAndBuildChannelFromMetadata() {
    val provenance =
      OutpostBuildProvenanceCore.read(
        mapOf(
          OutpostBuildProvenanceCore.NATIVE_GIT_SHA_META_KEY to "  0012345ABCDEF  ",
          OutpostBuildProvenanceCore.BUILD_CHANNEL_META_KEY to "  DOGFOOD ",
        ),
      )

    assertEquals("0012345abcdef", provenance.nativeGitSha)
    assertEquals(OutpostBuildChannel.DOGFOOD, provenance.buildChannel)
    assertEquals(
      mapOf(
        "nativeGitSha" to "0012345abcdef",
        "buildChannel" to "dogfood",
      ),
      provenance.toMap(),
    )
  }

  @Test
  fun preservesAllDigitLeadingZeroGitShaStrings() {
    val provenance =
      OutpostBuildProvenanceCore.read(
        mapOf(
          OutpostBuildProvenanceCore.NATIVE_GIT_SHA_META_KEY to "0012345",
          OutpostBuildProvenanceCore.BUILD_CHANNEL_META_KEY to "release",
        ),
      )

    assertEquals("0012345", provenance.nativeGitSha)
    assertEquals(OutpostBuildChannel.RELEASE, provenance.buildChannel)
  }

  @Test
  fun returnsNullFieldsWhenMetadataIsMissingBlankMalformedOrWrongType() {
    val empty = OutpostBuildProvenanceCore.read(null)
    assertNull(empty.nativeGitSha)
    assertNull(empty.buildChannel)

    val malformed =
      OutpostBuildProvenanceCore.read(
        mapOf(
          OutpostBuildProvenanceCore.NATIVE_GIT_SHA_META_KEY to "not-hex!",
          OutpostBuildProvenanceCore.BUILD_CHANNEL_META_KEY to "staging",
        ),
      )
    assertNull(malformed.nativeGitSha)
    assertNull(malformed.buildChannel)

    val wrongType =
      OutpostBuildProvenanceCore.read(
        mapOf(
          OutpostBuildProvenanceCore.NATIVE_GIT_SHA_META_KEY to 1234567,
          OutpostBuildProvenanceCore.BUILD_CHANNEL_META_KEY to "development",
        ),
      )
    assertNull(wrongType.nativeGitSha)
    assertEquals(OutpostBuildChannel.DEVELOPMENT, wrongType.buildChannel)
  }

  @Test
  fun keepsReturningNativeShaAWhenOtaManifestMetadataCarriesShaB() {
    val provenance =
      OutpostBuildProvenanceCore.read(
        mapOf(
          OutpostBuildProvenanceCore.NATIVE_GIT_SHA_META_KEY to "aaaaaaa1111111",
          OutpostBuildProvenanceCore.BUILD_CHANNEL_META_KEY to "dogfood",
          "expo.modules.updates.OTA_MANIFEST_GIT_SHA" to "bbbbbbb2222222",
        ),
      )

    assertEquals("aaaaaaa1111111", provenance.nativeGitSha)
    assertEquals(OutpostBuildChannel.DOGFOOD, provenance.buildChannel)
  }
}
