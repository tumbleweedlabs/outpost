package com.tumbleweedlabs.outpost.buildprovenance

enum class OutpostBuildChannel(val wireValue: String) {
  DEVELOPMENT("development"),
  DOGFOOD("dogfood"),
  RELEASE("release"),
  ;

  companion object {
    fun fromRaw(raw: Any?): OutpostBuildChannel? {
      val normalized = (raw as? String)?.trim()?.lowercase() ?: return null
      return entries.firstOrNull { it.wireValue == normalized }
    }
  }
}

data class OutpostNativeBuildProvenance(
  val nativeGitSha: String?,
  val buildChannel: OutpostBuildChannel?,
) {
  fun toMap(): Map<String, String?> =
    mapOf(
      "nativeGitSha" to nativeGitSha,
      "buildChannel" to buildChannel?.wireValue,
    )
}

object OutpostBuildProvenanceCore {
  const val NATIVE_GIT_SHA_META_KEY = "com.tumbleweedlabs.outpost.NATIVE_GIT_SHA"
  const val BUILD_CHANNEL_META_KEY = "com.tumbleweedlabs.outpost.BUILD_CHANNEL"

  fun parse(rawNativeGitSha: Any?, rawBuildChannel: Any?): OutpostNativeBuildProvenance =
    OutpostNativeBuildProvenance(
      nativeGitSha = normalizeGitSha(rawNativeGitSha),
      buildChannel = OutpostBuildChannel.fromRaw(rawBuildChannel),
    )

  fun read(metaData: Map<String, Any?>?): OutpostNativeBuildProvenance {
    if (metaData == null) {
      return OutpostNativeBuildProvenance(nativeGitSha = null, buildChannel = null)
    }
    return parse(
      rawNativeGitSha = metaData[NATIVE_GIT_SHA_META_KEY],
      rawBuildChannel = metaData[BUILD_CHANNEL_META_KEY],
    )
  }

  fun normalizeGitSha(raw: Any?): String? {
    val trimmed = (raw as? String)?.trim() ?: return null
    if (trimmed.length < 7 || trimmed.length > 40) {
      return null
    }
    val lowered = trimmed.lowercase()
    for (ch in lowered) {
      val isDigit = ch in '0'..'9'
      val isHexLower = ch in 'a'..'f'
      if (!isDigit && !isHexLower) {
        return null
      }
    }
    return lowered
  }
}
