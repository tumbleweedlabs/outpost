const { X509Certificate } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  AndroidConfig,
  withAndroidManifest,
  withInfoPlist,
  withStringsXml,
} = require('@expo/config-plugins');

const OUTPOST_MOBILE_DOGFOOD_OTA_ENV = 'OUTPOST_MOBILE_DOGFOOD_OTA';
const OUTPOST_MOBILE_UPDATES_URL_ENV = 'OUTPOST_MOBILE_UPDATES_URL';
const OUTPOST_MOBILE_OTA_CERT_PATH_ENV = 'OUTPOST_MOBILE_OTA_CERT_PATH';
const OUTPOST_MOBILE_GIT_SHA_ENV = 'OUTPOST_MOBILE_GIT_SHA';
const OUTPOST_MOBILE_BUILD_CHANNEL_ENV = 'OUTPOST_MOBILE_BUILD_CHANNEL';

const DEFAULT_DOGFOOD_UPDATES_URL = 'https://updates.outpost.tumbleweedlabs.com/api/manifest';
const DEFAULT_DOGFOOD_CERT_RELATIVE_PATH = './certs/certificate.pem';
const TEST_DOGFOOD_CERT_RELATIVE_PATH = './certs/test-certificate.pem';
const DOGFOOD_CODE_SIGNING_METADATA = Object.freeze({
  keyid: 'main',
  alg: 'rsa-v1_5-sha256',
});

const IOS_NATIVE_GIT_SHA_PLIST_KEY = 'OutpostNativeGitSha';
const IOS_BUILD_CHANNEL_PLIST_KEY = 'OutpostBuildChannel';
const ANDROID_NATIVE_GIT_SHA_META_KEY = 'com.tumbleweedlabs.outpost.NATIVE_GIT_SHA';
const ANDROID_BUILD_CHANNEL_META_KEY = 'com.tumbleweedlabs.outpost.BUILD_CHANNEL';
const ANDROID_NATIVE_GIT_SHA_STRING_NAME = 'outpost_native_git_sha';
const ANDROID_BUILD_CHANNEL_STRING_NAME = 'outpost_build_channel';

const GIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const BUILD_CHANNELS = Object.freeze(['development', 'dogfood', 'release']);

function parseBooleanEnvFlag(env, envName) {
  const raw = env?.[envName];
  if (raw === undefined || raw === null) {
    return false;
  }
  const trimmed = String(raw).trim().toLowerCase();
  if (trimmed === '' || trimmed === '0' || trimmed === 'false') {
    return false;
  }
  if (trimmed === '1' || trimmed === 'true') {
    return true;
  }
  throw new Error(
    `Invalid ${envName} value "${String(raw)}". Expected "1", "0", "true", "false", or unset.`,
  );
}

function validateHttpsUpdatesUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(
      `Invalid ${OUTPOST_MOBILE_UPDATES_URL_ENV} value "${rawUrl}". Expected a valid HTTPS URL.`,
    );
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    throw new Error(
      `${OUTPOST_MOBILE_UPDATES_URL_ENV} must use HTTPS (got "${rawUrl}").`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      `${OUTPOST_MOBILE_UPDATES_URL_ENV} must not embed credentials (got "${rawUrl}").`,
    );
  }
  return rawUrl;
}

function resolveCodeSigningCertificatePath(projectRoot, rawCertPath) {
  const trimmed = rawCertPath && rawCertPath.trim().length > 0
    ? rawCertPath.trim()
    : DEFAULT_DOGFOOD_CERT_RELATIVE_PATH;
  const absolutePath = path.isAbsolute(trimmed)
    ? trimmed
    : path.resolve(projectRoot, trimmed);

  if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
    throw new Error(
      `Dogfood OTA code-signing certificate not found at "${absolutePath}". ` +
        `Commit mobile/certs/certificate.pem before enabling ${OUTPOST_MOBILE_DOGFOOD_OTA_ENV}=1 ` +
        `or pass ${OUTPOST_MOBILE_OTA_CERT_PATH_ENV} for test fixtures.`,
    );
  }

  const pem = fs.readFileSync(absolutePath, 'utf8');
  try {
    new X509Certificate(pem);
  } catch (error) {
    throw new Error(
      `Invalid X.509 code-signing certificate at "${absolutePath}": ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const expoRelativePath = path.isAbsolute(trimmed)
    ? path.relative(projectRoot, absolutePath).split(path.sep).join('/')
    : trimmed.split(path.sep).join('/');

  return { absolutePath, expoRelativePath };
}

function resolveDogfoodOtaConfig({ variant, projectRoot, env = process.env }) {
  const enabled = parseBooleanEnvFlag(env, OUTPOST_MOBILE_DOGFOOD_OTA_ENV);
  if (!enabled) {
    return {
      enabled: false,
      updates: {
        enabled: false,
        checkAutomatically: 'NEVER',
      },
      runtimeVersion: undefined,
      certificatePath: null,
    };
  }

  if (variant !== 'production') {
    throw new Error(
      `${OUTPOST_MOBILE_DOGFOOD_OTA_ENV}=1 is only allowed with APP_VARIANT=production (got "${String(variant)}").`,
    );
  }

  const rawUrl =
    typeof env?.[OUTPOST_MOBILE_UPDATES_URL_ENV] === 'string' &&
    env[OUTPOST_MOBILE_UPDATES_URL_ENV].trim().length > 0
      ? env[OUTPOST_MOBILE_UPDATES_URL_ENV].trim()
      : DEFAULT_DOGFOOD_UPDATES_URL;
  const url = validateHttpsUpdatesUrl(rawUrl);

  const rawCertPath =
    typeof env?.[OUTPOST_MOBILE_OTA_CERT_PATH_ENV] === 'string'
      ? env[OUTPOST_MOBILE_OTA_CERT_PATH_ENV]
      : undefined;
  const { absolutePath, expoRelativePath } = resolveCodeSigningCertificatePath(
    projectRoot,
    rawCertPath,
  );

  return {
    enabled: true,
    updates: {
      enabled: true,
      url,
      checkAutomatically: 'ON_ERROR_RECOVERY',
      fallbackToCacheTimeout: 0,
      codeSigningCertificate: expoRelativePath,
      codeSigningMetadata: { ...DOGFOOD_CODE_SIGNING_METADATA },
    },
    runtimeVersion: { policy: 'fingerprint' },
    certificatePath: absolutePath,
  };
}

function resolveNativeBuildProvenance({ variant, dogfoodOtaEnabled, env = process.env }) {
  const expectedChannel =
    variant === 'development'
      ? 'development'
      : dogfoodOtaEnabled
        ? 'dogfood'
        : 'release';

  const rawChannel = env?.[OUTPOST_MOBILE_BUILD_CHANNEL_ENV];
  if (rawChannel !== undefined && rawChannel !== null && String(rawChannel).trim() !== '') {
    const normalizedChannel = String(rawChannel).trim().toLowerCase();
    if (!BUILD_CHANNELS.includes(normalizedChannel)) {
      throw new Error(
        `Invalid ${OUTPOST_MOBILE_BUILD_CHANNEL_ENV} value "${String(rawChannel)}". ` +
          `Expected one of: ${BUILD_CHANNELS.join(', ')}.`,
      );
    }
    if (normalizedChannel !== expectedChannel) {
      throw new Error(
        `${OUTPOST_MOBILE_BUILD_CHANNEL_ENV}="${normalizedChannel}" conflicts with variant="${variant}" ` +
          `and ${OUTPOST_MOBILE_DOGFOOD_OTA_ENV}=${dogfoodOtaEnabled ? '1' : '0'} (expected "${expectedChannel}").`,
      );
    }
  }

  let nativeGitSha = null;
  const rawSha = env?.[OUTPOST_MOBILE_GIT_SHA_ENV];
  if (rawSha !== undefined && rawSha !== null && String(rawSha).trim() !== '') {
    const trimmedSha = String(rawSha).trim();
    if (!GIT_SHA_PATTERN.test(trimmedSha)) {
      throw new Error(
        `Invalid ${OUTPOST_MOBILE_GIT_SHA_ENV} value "${String(rawSha)}". Expected 7-40 hexadecimal characters.`,
      );
    }
    nativeGitSha = trimmedSha.toLowerCase();
  }

  return {
    nativeGitSha,
    buildChannel: expectedChannel,
  };
}

function applyIosBuildProvenanceInfoPlist(infoPlist, provenance) {
  const next = {
    ...infoPlist,
    [IOS_BUILD_CHANNEL_PLIST_KEY]: provenance.buildChannel,
  };
  if (provenance.nativeGitSha) {
    next[IOS_NATIVE_GIT_SHA_PLIST_KEY] = provenance.nativeGitSha;
  } else {
    delete next[IOS_NATIVE_GIT_SHA_PLIST_KEY];
  }
  return next;
}

function applyAndroidBuildProvenanceManifest(androidManifest, provenance) {
  const mainApplication = AndroidConfig.Manifest.getMainApplicationOrThrow(androidManifest);
  AndroidConfig.Manifest.addMetaDataItemToMainApplication(
    mainApplication,
    ANDROID_BUILD_CHANNEL_META_KEY,
    `@string/${ANDROID_BUILD_CHANNEL_STRING_NAME}`,
  );
  if (provenance.nativeGitSha) {
    AndroidConfig.Manifest.addMetaDataItemToMainApplication(
      mainApplication,
      ANDROID_NATIVE_GIT_SHA_META_KEY,
      `@string/${ANDROID_NATIVE_GIT_SHA_STRING_NAME}`,
    );
  } else {
    AndroidConfig.Manifest.removeMetaDataItemFromMainApplication(
      mainApplication,
      ANDROID_NATIVE_GIT_SHA_META_KEY,
    );
  }
  return androidManifest;
}

function applyAndroidBuildProvenanceStrings(stringsXml, provenance) {
  let next = AndroidConfig.Strings.setStringItem(
    [
      AndroidConfig.Resources.buildResourceItem({
        name: ANDROID_BUILD_CHANNEL_STRING_NAME,
        value: provenance.buildChannel,
        translatable: false,
      }),
    ],
    stringsXml,
  );
  if (provenance.nativeGitSha) {
    next = AndroidConfig.Strings.setStringItem(
      [
        AndroidConfig.Resources.buildResourceItem({
          name: ANDROID_NATIVE_GIT_SHA_STRING_NAME,
          value: provenance.nativeGitSha,
          translatable: false,
        }),
      ],
      next,
    );
  } else {
    next = AndroidConfig.Strings.removeStringItem(ANDROID_NATIVE_GIT_SHA_STRING_NAME, next);
  }
  return next;
}

function withOutpostBuildProvenance(config, provenance) {
  let next = withInfoPlist(config, (modConfig) => {
    modConfig.modResults = applyIosBuildProvenanceInfoPlist(modConfig.modResults, provenance);
    return modConfig;
  });
  next = withAndroidManifest(next, (modConfig) => {
    modConfig.modResults = applyAndroidBuildProvenanceManifest(modConfig.modResults, provenance);
    return modConfig;
  });
  next = withStringsXml(next, (modConfig) => {
    modConfig.modResults = applyAndroidBuildProvenanceStrings(modConfig.modResults, provenance);
    return modConfig;
  });
  return next;
}

module.exports = {
  ANDROID_BUILD_CHANNEL_META_KEY,
  ANDROID_BUILD_CHANNEL_STRING_NAME,
  ANDROID_NATIVE_GIT_SHA_META_KEY,
  ANDROID_NATIVE_GIT_SHA_STRING_NAME,
  BUILD_CHANNELS,
  DEFAULT_DOGFOOD_CERT_RELATIVE_PATH,
  DEFAULT_DOGFOOD_UPDATES_URL,
  DOGFOOD_CODE_SIGNING_METADATA,
  GIT_SHA_PATTERN,
  IOS_BUILD_CHANNEL_PLIST_KEY,
  IOS_NATIVE_GIT_SHA_PLIST_KEY,
  OUTPOST_MOBILE_BUILD_CHANNEL_ENV,
  OUTPOST_MOBILE_DOGFOOD_OTA_ENV,
  OUTPOST_MOBILE_GIT_SHA_ENV,
  OUTPOST_MOBILE_OTA_CERT_PATH_ENV,
  OUTPOST_MOBILE_UPDATES_URL_ENV,
  TEST_DOGFOOD_CERT_RELATIVE_PATH,
  applyAndroidBuildProvenanceManifest,
  applyAndroidBuildProvenanceStrings,
  applyIosBuildProvenanceInfoPlist,
  resolveDogfoodOtaConfig,
  resolveNativeBuildProvenance,
  withOutpostBuildProvenance,
};
