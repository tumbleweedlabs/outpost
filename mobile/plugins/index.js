module.exports = {
  ...require('./identity-manifest'),
  ...require('./with-android-gwp-asan'),
  ...require('./with-android-network-security'),
  ...require('./with-android-proguard-rules'),
  ...require('./with-android-push'),
  ...require('./with-backup-exclusion'),
  ...require('./with-outpost-app-icons'),
  ...require('./with-outpost-build-provenance'),
  ...require('./with-outpost-identity'),
  ...require('./with-outpost-permissions'),
};
