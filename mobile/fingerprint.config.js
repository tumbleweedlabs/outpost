const { Buffer } = require('node:buffer');
const fs = require('node:fs');
const path = require('node:path');

const {
  OUTPOST_MOBILE_DOGFOOD_OTA_ENV,
  resolveDogfoodOtaConfig,
  resolveVariantName,
} = require('./plugins');

const NATIVE_COMPAT_FILENAME = 'native-compat.json';

function toPosixPath(filePath) {
  return filePath.split(path.sep).join('/');
}

function loadNativeCompatMarker(projectRoot = __dirname) {
  const markerPath = path.join(projectRoot, NATIVE_COMPAT_FILENAME);
  if (!fs.existsSync(markerPath)) {
    throw new Error(
      `Missing committed native compatibility marker at "${markerPath}" (${NATIVE_COMPAT_FILENAME}).`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${NATIVE_COMPAT_FILENAME} at "${markerPath}": ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${NATIVE_COMPAT_FILENAME} must contain a JSON object.`);
  }
  if (parsed.schemaVersion !== 1) {
    throw new Error(
      `Unsupported ${NATIVE_COMPAT_FILENAME} schemaVersion "${String(parsed.schemaVersion)}" (expected 1).`,
    );
  }
  if (
    typeof parsed.nativeCompatVersion !== 'number' ||
    !Number.isInteger(parsed.nativeCompatVersion) ||
    parsed.nativeCompatVersion < 1
  ) {
    throw new Error(
      `Invalid ${NATIVE_COMPAT_FILENAME} nativeCompatVersion "${String(parsed.nativeCompatVersion)}" (expected a positive integer >= 1).`,
    );
  }
  return {
    schemaVersion: 1,
    nativeCompatVersion: parsed.nativeCompatVersion,
  };
}

function sortJsonValue(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => sortJsonValue(item))
      .sort((a, b) => {
        const sa = JSON.stringify(a);
        const sb = JSON.stringify(b);
        if (sa < sb) return -1;
        if (sa > sb) return 1;
        return 0;
      });
  }
  if (value !== null && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortJsonValue(value[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Strips volatile build provenance (`extra.outpostBuild`, e.g. commit SHA and
 * channel metadata) from the serialized `expoConfig` fingerprint source so pure
 * JS/TS commits never churn the native runtime fingerprint, while preserving
 * `extra.outpostIdentity`, entitlement flags, plugins, and `updates` config.
 */
function fileHookTransform(source, chunk, isEndOfFile) {
  if (source.type !== 'contents' || source.id !== 'expoConfig') {
    return chunk;
  }
  if (chunk == null) {
    return null;
  }
  const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
  if (!isEndOfFile || text.length === 0) {
    return chunk;
  }
  const parsed = JSON.parse(text);
  if (parsed && typeof parsed === 'object' && parsed.extra && typeof parsed.extra === 'object') {
    delete parsed.extra.outpostBuild;
  }
  return JSON.stringify(sortJsonValue(parsed));
}

function buildExtraSources(projectRoot = __dirname, env = process.env) {
  // Always validate the committed native-compat marker so missing/malformed
  // markers fail loudly instead of producing a silent fingerprint drift.
  loadNativeCompatMarker(projectRoot);

  const sources = [
    {
      type: 'file',
      filePath: NATIVE_COMPAT_FILENAME,
      reasons: ['outpostNativeCompatMarker'],
    },
  ];

  const optionalStaticFiles = [
    { filePath: 'identity.manifest.json', reason: 'outpostIdentityManifest' },
    { filePath: 'fingerprint.config.js', reason: 'outpostFingerprintConfig' },
  ];
  for (const { filePath, reason } of optionalStaticFiles) {
    if (fs.existsSync(path.join(projectRoot, filePath))) {
      sources.push({
        type: 'file',
        filePath,
        reasons: [reason],
      });
    }
  }

  // Native directories outside Expo autolinking (e.g., iOS Share Extension
  // pure-Swift target and alternate iOS AppIcon asset sets). Because
  // fingerprint.config.js is platform-agnostic, these extraSources are hashed
  // for both platforms (intentional safe over-invalidation on rare iOS
  // extension/icon edits rather than risking a missed native build).
  const optionalNativeDirs = [
    { filePath: 'modules/outpost-share/ios', reason: 'outpostSharedSwiftSources' },
    { filePath: 'assets/app-icons', reason: 'outpostAppIcons' },
  ];
  for (const { filePath, reason } of optionalNativeDirs) {
    const absDir = path.join(projectRoot, filePath);
    if (fs.existsSync(absDir) && fs.statSync(absDir).isDirectory()) {
      sources.push({
        type: 'dir',
        filePath,
        reasons: [reason],
      });
    }
  }

  // Hash the active code-signing public certificate contents whenever dogfood
  // OTA is enabled so in-place certificate rotation invalidates the native
  // fingerprint automatically.
  const rawDogfoodFlag = env?.[OUTPOST_MOBILE_DOGFOOD_OTA_ENV];
  if (
    rawDogfoodFlag !== undefined &&
    String(rawDogfoodFlag).trim() !== '' &&
    String(rawDogfoodFlag).trim() !== '0'
  ) {
    const variant = resolveVariantName(env?.APP_VARIANT);
    const dogfoodOta = resolveDogfoodOtaConfig({ variant, projectRoot, env });
    if (dogfoodOta.enabled && dogfoodOta.certificatePath) {
      const rel = path.relative(projectRoot, dogfoodOta.certificatePath);
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
        sources.push({
          type: 'file',
          filePath: toPosixPath(rel),
          reasons: ['outpostCodeSigningCertificate'],
          overrideHashKey: 'outpostCodeSigningCertificate:contentsOnly',
        });
      } else {
        sources.push({
          type: 'contents',
          id: 'outpostCodeSigningCertificate:contentsOnly',
          contents: fs.readFileSync(dogfoodOta.certificatePath, 'utf8'),
          reasons: ['outpostCodeSigningCertificate'],
        });
      }
    }
  }

  return sources;
}

const config = {
  preset: 'balanced',
  // Always ignore generated CNG directories and native unit-test build outputs
  // (SwiftPM .build/.swiftpm from `swift test`, Android Gradle build/.gradle)
  // so fingerprints stay identical across clean Linux/macOS CI runs, local runs,
  // and post-test/post-prebuild native builds.
  ignorePaths: [
    'android/**/*',
    'ios/**/*',
    'modules/**/.build/**/*',
    'modules/**/.swiftpm/**/*',
    'modules/**/android/build/**/*',
    'modules/**/android/.gradle/**/*',
  ],
  fileHookTransform,
  get extraSources() {
    return buildExtraSources(__dirname, process.env);
  },
};

module.exports = config;
module.exports.NATIVE_COMPAT_FILENAME = NATIVE_COMPAT_FILENAME;
module.exports.buildExtraSources = buildExtraSources;
module.exports.loadNativeCompatMarker = loadNativeCompatMarker;
