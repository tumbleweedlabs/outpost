const { AndroidConfig, withAndroidManifest } = require('@expo/config-plugins');

const ANDROID_GWP_ASAN_MODE = 'never';

/**
 * Sets `android:gwpAsanMode="never"` on `<application>` in AndroidManifest.xml.
 *
 * Android 14+ enables Recoverable GWP-ASan probabilistically (~1% of app
 * launches) when `android:gwpAsanMode` is unset. On x86_64, `libhermesvm.so`
 * is built without frame pointers so `rbp` holds ordinary data; when GWP-ASan
 * samples a deallocation on Hermes's `hoost_make_fcontext` fiber stack (which
 * sits below the main thread stack), Bionic's `android_unsafe_frame_pointer_chase`
 * bounds check accepts that stale register value and reads an unreadable page,
 * crashing the app on launch with `SIGSEGV (SEGV_ACCERR)`.
 *
 * Tracked upstream in:
 * - https://github.com/facebook/hermes/issues/2225
 * - https://github.com/software-mansion/react-native-reanimated/issues/10959
 *
 * Removal condition: remove only once x86_64 Hermes preserves frame pointers
 * or Bionic fixes the frame-pointer walk — not merely when hermes#1874 is present.
 */
function applyAndroidGwpAsanManifest(androidManifest) {
  const mainApplication = AndroidConfig.Manifest.getMainApplicationOrThrow(androidManifest);
  mainApplication.$['android:gwpAsanMode'] = ANDROID_GWP_ASAN_MODE;
  return androidManifest;
}

function withAndroidGwpAsan(config) {
  return withAndroidManifest(config, (modConfig) => {
    modConfig.modResults = applyAndroidGwpAsanManifest(modConfig.modResults);
    return modConfig;
  });
}

module.exports = {
  ANDROID_GWP_ASAN_MODE,
  applyAndroidGwpAsanManifest,
  withAndroidGwpAsan,
};
