package com.tumbleweedlabs.outpost.buildprovenance

import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Expo native module reading immutable native build provenance (Git SHA and
 * build channel) directly from Android application manifest `<meta-data>`
 * backed by `strings.xml`, independently of OTA JS manifests.
 */
class OutpostBuildProvenanceModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("OutpostBuildProvenance")

    Function("getNativeBuildProvenance") {
      readNativeBuildProvenance().toMap()
    }
  }

  private fun readNativeBuildProvenance(): OutpostNativeBuildProvenance {
    val context = appContext.reactContext ?: return OutpostNativeBuildProvenance(null, null)
    val metaData = loadApplicationMetaData(context.packageManager, context.packageName)
    return OutpostBuildProvenanceCore.parse(
      rawNativeGitSha = metaData?.getString(OutpostBuildProvenanceCore.NATIVE_GIT_SHA_META_KEY),
      rawBuildChannel = metaData?.getString(OutpostBuildProvenanceCore.BUILD_CHANNEL_META_KEY),
    )
  }

  private fun loadApplicationMetaData(
    packageManager: PackageManager,
    packageName: String,
  ): Bundle? =
    runCatching {
      val appInfo =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          packageManager.getApplicationInfo(
            packageName,
            PackageManager.ApplicationInfoFlags.of(PackageManager.GET_META_DATA.toLong()),
          )
        } else {
          @Suppress("DEPRECATION")
          packageManager.getApplicationInfo(packageName, PackageManager.GET_META_DATA)
        }
      appInfo.metaData
    }.getOrNull()
}
