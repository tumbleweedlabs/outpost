const { Buffer } = require('node:buffer');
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
const OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV = 'OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG';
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

const CODE_SIGNING_EKU_OID = '1.3.6.1.5.5.7.3.3';
const KEY_USAGE_OID_BYTES = Buffer.from([0x55, 0x1d, 0x0f]); // 2.5.29.15
const SINGLE_CERT_PEM_PATTERN =
  /^\s*-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END CERTIFICATE-----\s*$/;

const IOS_NATIVE_GIT_SHA_PLIST_KEY = 'OutpostNativeGitSha';
const IOS_BUILD_CHANNEL_PLIST_KEY = 'OutpostBuildChannel';
const ANDROID_NATIVE_GIT_SHA_META_KEY = 'com.tumbleweedlabs.outpost.NATIVE_GIT_SHA';
const ANDROID_BUILD_CHANNEL_META_KEY = 'com.tumbleweedlabs.outpost.BUILD_CHANNEL';
const ANDROID_NATIVE_GIT_SHA_STRING_NAME = 'outpost_native_git_sha';
const ANDROID_BUILD_CHANNEL_STRING_NAME = 'outpost_build_channel';

const GIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const FULL_GIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const BUILD_CHANNELS = Object.freeze(['development', 'dogfood', 'release']);

function parseStrictBinaryFlag(env, envName) {
  const raw = env?.[envName];
  if (raw === undefined || raw === null) {
    return false;
  }
  const trimmed = String(raw).trim();
  if (trimmed === '' || trimmed === '0') {
    return false;
  }
  if (trimmed === '1') {
    return true;
  }
  throw new Error(
    `Invalid ${envName} value "${String(raw)}". Expected strictly "1", "0", or unset.`,
  );
}

function readDerElement(buf, offset, end) {
  if (offset >= end) {
    throw new Error('Truncated DER element');
  }
  const tag = buf[offset];
  let cursor = offset + 1;
  if (cursor >= end) {
    throw new Error('Truncated DER length');
  }
  const firstLenByte = buf[cursor];
  cursor += 1;
  let length;
  if ((firstLenByte & 0x80) === 0) {
    length = firstLenByte;
  } else {
    const numOctets = firstLenByte & 0x7f;
    if (numOctets === 0 || numOctets > 4 || cursor + numOctets > end) {
      throw new Error('Unsupported or truncated DER length');
    }
    length = 0;
    for (let i = 0; i < numOctets; i += 1) {
      length = (length << 8) | buf[cursor + i];
    }
    cursor += numOctets;
  }
  const valueEnd = cursor + length;
  if (valueEnd > end) {
    throw new Error('DER element exceeds parent bounds');
  }
  return { tag, valueStart: cursor, valueEnd, nextOffset: valueEnd };
}

/**
 * Parses X.509v3 TBSCertificate Extensions in DER and returns the KeyUsage
 * bit-string first byte (bit 0x80 = digitalSignature) or null if absent.
 */
function extractX509KeyUsageFirstByte(derBuffer) {
  const certSeq = readDerElement(derBuffer, 0, derBuffer.length);
  if (certSeq.tag !== 0x30) {
    return null;
  }
  const tbsSeq = readDerElement(derBuffer, certSeq.valueStart, certSeq.valueEnd);
  if (tbsSeq.tag !== 0x30) {
    return null;
  }

  let cursor = tbsSeq.valueStart;
  while (cursor < tbsSeq.valueEnd) {
    const field = readDerElement(derBuffer, cursor, tbsSeq.valueEnd);
    cursor = field.nextOffset;
    // Context-specific constructed [3] EXPLICIT Extensions
    if (field.tag !== 0xa3) {
      continue;
    }
    const extListSeq = readDerElement(derBuffer, field.valueStart, field.valueEnd);
    if (extListSeq.tag !== 0x30) {
      return null;
    }
    let extCursor = extListSeq.valueStart;
    while (extCursor < extListSeq.valueEnd) {
      const extSeq = readDerElement(derBuffer, extCursor, extListSeq.valueEnd);
      extCursor = extSeq.nextOffset;
      if (extSeq.tag !== 0x30) {
        continue;
      }
      const oidElem = readDerElement(derBuffer, extSeq.valueStart, extSeq.valueEnd);
      if (oidElem.tag !== 0x06) {
        continue;
      }
      const oidBytes = derBuffer.subarray(oidElem.valueStart, oidElem.valueEnd);
      if (!oidBytes.equals(KEY_USAGE_OID_BYTES)) {
        continue;
      }
      let nextElem = readDerElement(derBuffer, oidElem.nextOffset, extSeq.valueEnd);
      if (nextElem.tag === 0x01) {
        // Optional critical BOOLEAN
        nextElem = readDerElement(derBuffer, nextElem.nextOffset, extSeq.valueEnd);
      }
      if (nextElem.tag !== 0x04) {
        return null;
      }
      // extnValue OCTET STRING wraps a DER BIT STRING (tag 0x03).
      const bitString = readDerElement(derBuffer, nextElem.valueStart, nextElem.valueEnd);
      if (bitString.tag !== 0x03 || bitString.valueEnd - bitString.valueStart < 2) {
        return null;
      }
      const unusedBits = derBuffer[bitString.valueStart];
      if (unusedBits > 7) {
        return null;
      }
      return derBuffer[bitString.valueStart + 1];
    }
  }
  return null;
}

function validateCodeSigningCertificatePem(pem, source, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  if (typeof pem !== 'string' || pem.trim().length === 0) {
    throw new Error(`Empty code-signing certificate at "${source}".`);
  }
  if (/PRIVATE KEY/i.test(pem)) {
    throw new Error(
      `Code-signing certificate at "${source}" must never contain a PRIVATE KEY block.`,
    );
  }
  const beginCount = (pem.match(/-----BEGIN [A-Z0-9 ]+-----/g) ?? []).length;
  const endCount = (pem.match(/-----END [A-Z0-9 ]+-----/g) ?? []).length;
  if (beginCount !== 1 || endCount !== 1 || !SINGLE_CERT_PEM_PATTERN.test(pem)) {
    throw new Error(
      `Code-signing certificate at "${source}" must contain strictly one PEM CERTIFICATE block with no extra blocks or trailing content.`,
    );
  }

  let cert;
  try {
    cert = new X509Certificate(pem);
  } catch (error) {
    throw new Error(
      `Invalid X.509 code-signing certificate at "${source}": ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  if (cert.publicKey.asymmetricKeyType !== 'rsa') {
    throw new Error(
      `Code-signing certificate at "${source}" must use an RSA public key (got "${String(cert.publicKey.asymmetricKeyType)}").`,
    );
  }
  if (cert.ca) {
    throw new Error(
      `Code-signing certificate at "${source}" must be a leaf code-signing certificate, not a CA certificate (CA:TRUE).`,
    );
  }
  if (now < cert.validFromDate || now > cert.validToDate) {
    throw new Error(
      `Code-signing certificate at "${source}" is outside its validity window (${cert.validFrom} .. ${cert.validTo}).`,
    );
  }

  const keyUsageByte = extractX509KeyUsageFirstByte(cert.raw);
  if (keyUsageByte === null || (keyUsageByte & 0x80) === 0) {
    throw new Error(
      `Code-signing certificate at "${source}" is missing X.509v3 Key Usage "digitalSignature" required by expo-updates.`,
    );
  }

  // Node's X509Certificate.keyUsage returns the Extended Key Usage OID list.
  const extendedKeyUsage = Array.isArray(cert.keyUsage) ? cert.keyUsage : [];
  if (!extendedKeyUsage.includes(CODE_SIGNING_EKU_OID)) {
    throw new Error(
      `Code-signing certificate at "${source}" is missing X.509v3 Extended Key Usage "codeSigning" (${CODE_SIGNING_EKU_OID}) required by expo-updates.`,
    );
  }

  return cert;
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

function resolveCodeSigningCertificatePath(projectRoot, rawCertPath, allowTestOtaConfig) {
  const hasExplicitOverride = typeof rawCertPath === 'string' && rawCertPath.trim().length > 0;
  const trimmed = hasExplicitOverride ? rawCertPath.trim() : DEFAULT_DOGFOOD_CERT_RELATIVE_PATH;
  const absolutePath = path.isAbsolute(trimmed)
    ? trimmed
    : path.resolve(projectRoot, trimmed);
  const defaultAbsolutePath = path.resolve(projectRoot, DEFAULT_DOGFOOD_CERT_RELATIVE_PATH);
  const testAbsolutePath = path.resolve(projectRoot, TEST_DOGFOOD_CERT_RELATIVE_PATH);

  if (absolutePath !== defaultAbsolutePath && !allowTestOtaConfig) {
    throw new Error(
      `Non-default ${OUTPOST_MOBILE_OTA_CERT_PATH_ENV} ("${trimmed}") requires ${OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV}=1.`,
    );
  }

  if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
    throw new Error(
      `Dogfood OTA code-signing certificate not found at "${absolutePath}". ` +
        `Commit mobile/certs/certificate.pem before enabling ${OUTPOST_MOBILE_DOGFOOD_OTA_ENV}=1 ` +
        `or pass ${OUTPOST_MOBILE_OTA_CERT_PATH_ENV} with ${OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV}=1 for test fixtures.`,
    );
  }

  const pem = fs.readFileSync(absolutePath, 'utf8');
  const cert = validateCodeSigningCertificatePem(pem, absolutePath);

  const isTestCert =
    absolutePath === testAbsolutePath || /NOT FOR PRODUCTION/i.test(cert.subject);
  if (isTestCert && !allowTestOtaConfig) {
    throw new Error(
      `Refusing to embed test code-signing certificate ("${cert.subject}") without ${OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV}=1.`,
    );
  }

  const expoRelativePath = path.isAbsolute(trimmed)
    ? path.relative(projectRoot, absolutePath).split(path.sep).join('/')
    : trimmed.split(path.sep).join('/');

  return { absolutePath, expoRelativePath };
}

function resolveDogfoodOtaConfig({ variant, projectRoot, env = process.env }) {
  const enabled = parseStrictBinaryFlag(env, OUTPOST_MOBILE_DOGFOOD_OTA_ENV);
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

  const allowTestOtaConfig = parseStrictBinaryFlag(env, OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV);

  const rawUrl =
    typeof env?.[OUTPOST_MOBILE_UPDATES_URL_ENV] === 'string' &&
    env[OUTPOST_MOBILE_UPDATES_URL_ENV].trim().length > 0
      ? env[OUTPOST_MOBILE_UPDATES_URL_ENV].trim()
      : DEFAULT_DOGFOOD_UPDATES_URL;
  const url = validateHttpsUpdatesUrl(rawUrl);
  if (url !== DEFAULT_DOGFOOD_UPDATES_URL && !allowTestOtaConfig) {
    throw new Error(
      `Non-default ${OUTPOST_MOBILE_UPDATES_URL_ENV} ("${url}") requires ${OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV}=1.`,
    );
  }

  const rawCertPath =
    typeof env?.[OUTPOST_MOBILE_OTA_CERT_PATH_ENV] === 'string'
      ? env[OUTPOST_MOBILE_OTA_CERT_PATH_ENV]
      : undefined;
  const { absolutePath, expoRelativePath } = resolveCodeSigningCertificatePath(
    projectRoot,
    rawCertPath,
    allowTestOtaConfig,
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
  const hasSha = rawSha !== undefined && rawSha !== null && String(rawSha).trim() !== '';
  if (dogfoodOtaEnabled) {
    if (!hasSha) {
      throw new Error(
        `${OUTPOST_MOBILE_GIT_SHA_ENV} is required (full 40-character hex commit SHA) when ${OUTPOST_MOBILE_DOGFOOD_OTA_ENV}=1.`,
      );
    }
    const trimmedSha = String(rawSha).trim();
    if (!FULL_GIT_SHA_PATTERN.test(trimmedSha)) {
      throw new Error(
        `Invalid ${OUTPOST_MOBILE_GIT_SHA_ENV} value "${String(rawSha)}" for dogfood OTA build. Expected a full 40-character hexadecimal commit SHA.`,
      );
    }
    nativeGitSha = trimmedSha.toLowerCase();
  } else if (hasSha) {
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
  FULL_GIT_SHA_PATTERN,
  GIT_SHA_PATTERN,
  IOS_BUILD_CHANNEL_PLIST_KEY,
  IOS_NATIVE_GIT_SHA_PLIST_KEY,
  OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV,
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
  validateCodeSigningCertificatePem,
  withOutpostBuildProvenance,
};
