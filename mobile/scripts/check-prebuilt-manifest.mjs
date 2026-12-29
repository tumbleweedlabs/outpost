#!/usr/bin/env node
/**
 * Post-prebuild native manifest guard for Outpost mobile release pipelines.
 *
 * Inspects real generated Android (`AndroidManifest.xml`, `google-services.json`,
 * Gradle Firebase plugin config, optional merged manifest) and iOS (`Info.plist`,
 * `.entitlements` for main app + `OutpostNotificationService`, optional
 * `project.pbxproj` Team ID) artifacts written by `expo prebuild`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import plugins from '../plugins/index.js';

const {
  ANDROID_BLOCKED_PERMISSIONS,
  ANDROID_BUILD_CHANNEL_META_KEY,
  ANDROID_BUILD_CHANNEL_STRING_NAME,
  ANDROID_FIREBASE_MESSAGING_ACTION,
  ANDROID_GOOGLE_SERVICES_CLASSPATH,
  ANDROID_GOOGLE_SERVICES_DEST_RELATIVE_PATH,
  ANDROID_GOOGLE_SERVICES_PLUGIN,
  ANDROID_GWP_ASAN_MODE,
  ANDROID_IMPORT_MIME_TYPES,
  ANDROID_MAILTO_INTENT_ACTIONS,
  ANDROID_NATIVE_GIT_SHA_META_KEY,
  ANDROID_NATIVE_GIT_SHA_STRING_NAME,
  ANDROID_PUSH_SERVICE_NAME,
  ANDROID_PUSH_SERVICE_PRIORITY,
  ANDROID_REQUIRED_PERMISSIONS,
  ANDROID_WEBCAL_SCHEMES,
  APPLE_TEAM_ID_PATTERN,
  DEFAULT_DOGFOOD_CERT_RELATIVE_PATH,
  DEFAULT_DOGFOOD_UPDATES_URL,
  DOGFOOD_CODE_SIGNING_METADATA,
  FULL_GIT_SHA_PATTERN,
  GIT_SHA_PATTERN,
  IOS_ALLOWED_BACKGROUND_MODES,
  IOS_BACKGROUND_TASK_IDENTIFIERS,
  IOS_BUILD_CHANNEL_PLIST_KEY,
  IOS_EXTENSION_KEYS,
  IOS_IMPORT_DOCUMENT_TYPES,
  IOS_MAIL_CLIENT_ENTITLEMENT,
  IOS_NATIVE_GIT_SHA_PLIST_KEY,
  IOS_NOTIFICATION_FILTERING_ENTITLEMENT,
  OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV,
  OUTPOST_MOBILE_DOGFOOD_OTA_ENV,
  OUTPOST_MOBILE_GIT_SHA_ENV,
  OUTPOST_MOBILE_OTA_CERT_PATH_ENV,
  OUTPOST_MOBILE_UPDATES_URL_ENV,
  TEST_DOGFOOD_CERT_RELATIVE_PATH,
  loadIdentityManifest,
  resolveIdentity,
  resolveVariantName,
  validateCodeSigningCertificatePem,
  validateGoogleServicesJson,
} = plugins;

const DEFAULT_MOBILE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FINGERPRINT_RUNTIME_VERSION_SENTINEL = 'file:fingerprint';
const EXPECTED_RUNTIME_VERSION_PATTERN = /^[0-9a-f]{40}$/;
const ANDROID_UPDATES_META_KEYS = Object.freeze({
  ENABLED: 'expo.modules.updates.ENABLED',
  CHECK_ON_LAUNCH: 'expo.modules.updates.EXPO_UPDATES_CHECK_ON_LAUNCH',
  LAUNCH_WAIT_MS: 'expo.modules.updates.EXPO_UPDATES_LAUNCH_WAIT_MS',
  UPDATE_URL: 'expo.modules.updates.EXPO_UPDATE_URL',
  CODE_SIGNING_CERTIFICATE: 'expo.modules.updates.CODE_SIGNING_CERTIFICATE',
  CODE_SIGNING_METADATA: 'expo.modules.updates.CODE_SIGNING_METADATA',
  RUNTIME_VERSION: 'expo.modules.updates.EXPO_RUNTIME_VERSION',
  DISABLE_ANTI_BRICKING_MEASURES: 'expo.modules.updates.DISABLE_ANTI_BRICKING_MEASURES',
  REQUEST_HEADERS: 'expo.modules.updates.UPDATES_CONFIGURATION_REQUEST_HEADERS_KEY',
});
const ANDROID_RUNTIME_VERSION_STRING_NAME = 'expo_runtime_version';

const IOS_EXTENSION_RULES = Object.freeze({
  notificationServiceExtension: {
    label: 'NSE',
    extensionPointIdentifier: 'com.apple.usernotifications.service',
    principalClass: '$(PRODUCT_MODULE_NAME).NotificationService',
  },
  shareExtension: {
    label: 'Share Extension',
    extensionPointIdentifier: 'com.apple.share-services',
    principalClass: '$(PRODUCT_MODULE_NAME).ShareViewController',
  },
  fileProviderExtension: {
    label: 'File Provider',
    extensionPointIdentifier: 'com.apple.fileprovider-nonui',
    principalClass: '$(PRODUCT_MODULE_NAME).FileProviderExtension',
  },
});

export const EXPECTED_ANDROID_FOREGROUND_SERVICES = Object.freeze({
  'expo.modules.audio.service.AudioControlsService': 'mediaPlayback',
  'androidx.work.impl.foreground.SystemForegroundService': 'dataSync',
});

export const ALLOWED_ANDROID_FOREGROUND_SERVICE_PERMISSIONS = Object.freeze([
  'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
  'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
]);

export const ANDROID_SHARE_ACTIVITY_NAME = 'com.tumbleweedlabs.outpost.share.OutpostShareActivity';

export const ANDROID_SHARE_INTENT_ACTIONS = Object.freeze([
  'android.intent.action.SEND',
  'android.intent.action.SEND_MULTIPLE',
]);

export const ANDROID_SHARE_REQUIRED_MIME_TYPES = Object.freeze([
  'text/plain',
  'image/*',
  'video/*',
  'text/calendar',
  'text/vcard',
  'text/x-vcard',
  '*/*',
]);

export const ANDROID_DOCUMENTS_PROVIDER_NAME =
  'com.tumbleweedlabs.outpost.documents.OutpostDocumentsProvider';

export const ANDROID_DOCUMENTS_PROVIDER_PERMISSION = 'android.permission.MANAGE_DOCUMENTS';

export const ANDROID_DOCUMENTS_PROVIDER_ACTION = 'android.content.action.DOCUMENTS_PROVIDER';

function validateAndroidDocumentsProviderInAppNode(
  appNode,
  contextLabel,
  { expectedAuthorities = ['${applicationId}.documents'] } = {},
) {
  const errors = [];
  const providers = appNode.children.filter((c) => c.tag === 'provider');
  const docsProvider = providers.find(
    (provider) => provider.attrs['android:name'] === ANDROID_DOCUMENTS_PROVIDER_NAME,
  );
  if (!docsProvider) {
    errors.push(`${contextLabel} must declare ${ANDROID_DOCUMENTS_PROVIDER_NAME}`);
    return errors;
  }

  const authorities = docsProvider.attrs['android:authorities'];
  if (!expectedAuthorities.includes(authorities)) {
    errors.push(
      `${contextLabel} ${ANDROID_DOCUMENTS_PROVIDER_NAME} must declare android:authorities="${expectedAuthorities[0]}" (got "${String(authorities)}")`,
    );
  }
  if (docsProvider.attrs['android:exported'] !== 'true') {
    errors.push(
      `${contextLabel} must declare ${ANDROID_DOCUMENTS_PROVIDER_NAME} with android:exported="true"`,
    );
  }
  if (docsProvider.attrs['android:grantUriPermissions'] !== 'true') {
    errors.push(
      `${contextLabel} must declare ${ANDROID_DOCUMENTS_PROVIDER_NAME} with android:grantUriPermissions="true"`,
    );
  }
  if (docsProvider.attrs['android:permission'] !== ANDROID_DOCUMENTS_PROVIDER_PERMISSION) {
    errors.push(
      `${contextLabel} must declare ${ANDROID_DOCUMENTS_PROVIDER_NAME} with android:permission="${ANDROID_DOCUMENTS_PROVIDER_PERMISSION}"`,
    );
  }

  const intentFilters = docsProvider.children.filter((c) => c.tag === 'intent-filter');
  const hasDocumentsAction = intentFilters.some((filter) =>
    filter.children.some(
      (child) =>
        child.tag === 'action' && child.attrs['android:name'] === ANDROID_DOCUMENTS_PROVIDER_ACTION,
    ),
  );
  if (!hasDocumentsAction) {
    errors.push(
      `${contextLabel} ${ANDROID_DOCUMENTS_PROVIDER_NAME} must declare ${ANDROID_DOCUMENTS_PROVIDER_ACTION} intent-filter`,
    );
  }

  return errors;
}

export function validateAndroidDocumentsProviderModuleManifestXml(
  xml,
  { variant = 'production' } = {},
) {
  const contextLabel = `${variant} outpost-documents-provider AndroidManifest.xml`;
  let doc;
  try {
    doc = parseXmlDocument(xml);
  } catch (error) {
    return [
      `${contextLabel} parse error: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }

  const manifestNode = doc.children.find((c) => c.tag === 'manifest');
  if (!manifestNode) {
    return [`${contextLabel} is missing <manifest> root element`];
  }

  const errors = [];
  const blockedSet = new Set(ANDROID_BLOCKED_PERMISSIONS);
  for (const child of manifestNode.children) {
    if (child.tag !== 'uses-permission' && child.tag !== 'uses-permission-sdk-23') {
      continue;
    }
    const name = child.attrs['android:name'] ?? '<unknown>';
    if (blockedSet.has(name)) {
      errors.push(`${contextLabel} must not request banned permission "${name}"`);
    } else {
      errors.push(`${contextLabel} must not declare unexpected permission "${name}"`);
    }
  }

  const appNode = manifestNode.children.find((c) => c.tag === 'application');
  if (!appNode) {
    errors.push(`${contextLabel} is missing <application> element`);
    return errors;
  }

  errors.push(
    ...validateAndroidDocumentsProviderInAppNode(appNode, contextLabel, {
      expectedAuthorities: ['${applicationId}.documents'],
    }),
  );
  return errors;
}

function validateAndroidShareActivityInAppNode(appNode, contextLabel) {
  const errors = [];
  const activities = appNode.children.filter((c) => c.tag === 'activity');
  const shareActivity = activities.find(
    (activity) => activity.attrs['android:name'] === ANDROID_SHARE_ACTIVITY_NAME,
  );
  if (!shareActivity) {
    errors.push(`${contextLabel} must declare ${ANDROID_SHARE_ACTIVITY_NAME}`);
    return errors;
  }

  if (shareActivity.attrs['android:exported'] !== 'true') {
    errors.push(
      `${contextLabel} must declare ${ANDROID_SHARE_ACTIVITY_NAME} with android:exported="true"`,
    );
  }

  const intentFilters = shareActivity.children.filter((c) => c.tag === 'intent-filter');
  for (const actionName of ANDROID_SHARE_INTENT_ACTIONS) {
    const matchingFilters = intentFilters.filter(
      (filter) =>
        filter.children.some(
          (child) => child.tag === 'action' && child.attrs['android:name'] === actionName,
        ) &&
        filter.children.some(
          (child) =>
            child.tag === 'category' &&
            child.attrs['android:name'] === 'android.intent.category.DEFAULT',
        ),
    );
    if (matchingFilters.length === 0) {
      errors.push(
        `${contextLabel} ${ANDROID_SHARE_ACTIVITY_NAME} must declare ${actionName} intent-filter with android.intent.category.DEFAULT`,
      );
      continue;
    }
    const declaredMimes = new Set(
      matchingFilters.flatMap((filter) =>
        filter.children
          .filter((child) => child.tag === 'data' && child.attrs['android:mimeType'])
          .map((child) => child.attrs['android:mimeType']),
      ),
    );
    for (const requiredMime of ANDROID_SHARE_REQUIRED_MIME_TYPES) {
      if (!declaredMimes.has(requiredMime)) {
        errors.push(
          `${contextLabel} ${ANDROID_SHARE_ACTIVITY_NAME} ${actionName} intent-filter is missing MIME type "${requiredMime}"`,
        );
      }
    }
  }

  return errors;
}

export function validateAndroidShareModuleManifestXml(xml, { variant = 'production' } = {}) {
  const contextLabel = `${variant} outpost-share AndroidManifest.xml`;
  let doc;
  try {
    doc = parseXmlDocument(xml);
  } catch (error) {
    return [
      `${contextLabel} parse error: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }

  const manifestNode = doc.children.find((c) => c.tag === 'manifest');
  if (!manifestNode) {
    return [`${contextLabel} is missing <manifest> root element`];
  }

  const errors = [];
  const blockedSet = new Set(ANDROID_BLOCKED_PERMISSIONS);
  for (const child of manifestNode.children) {
    if (child.tag !== 'uses-permission' && child.tag !== 'uses-permission-sdk-23') {
      continue;
    }
    const name = child.attrs['android:name'] ?? '<unknown>';
    if (blockedSet.has(name)) {
      errors.push(`${contextLabel} must not request banned permission "${name}"`);
    } else {
      errors.push(`${contextLabel} must not declare unexpected permission "${name}"`);
    }
  }

  const appNode = manifestNode.children.find((c) => c.tag === 'application');
  if (!appNode) {
    errors.push(`${contextLabel} is missing <application> element`);
    return errors;
  }

  errors.push(...validateAndroidShareActivityInAppNode(appNode, contextLabel));
  return errors;
}

function decodeXmlEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (match, entity) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default:
        if (entity.startsWith('#x')) {
          return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
        }
        if (entity.startsWith('#')) {
          return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
        }
        return match;
    }
  });
}

function parseTagAttributes(rawAttrs) {
  const attrs = {};
  const attrPattern = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of rawAttrs.matchAll(attrPattern)) {
    const rawValue = match[2] !== undefined ? match[2] : (match[3] ?? '');
    attrs[match[1]] = decodeXmlEntities(rawValue);
  }
  return attrs;
}

/**
 * Minimal strict XML DOM parser for AndroidManifest.xml and Apple XML plists.
 * Strips XML comments/declarations/DOCTYPE before tokenizing so commented-out
 * elements can neither trigger false positives nor satisfy required elements.
 */
function parseXmlDocument(xml) {
  if (typeof xml !== 'string' || xml.trim().length === 0) {
    throw new Error('XML input is empty.');
  }

  const stripped = xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '');

  const root = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const tokenPattern =
    /<!\[CDATA\[([\s\S]*?)\]\]>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*)(\/?)\s*>|([^<]+)/g;

  let lastIndex = 0;
  for (const match of stripped.matchAll(tokenPattern)) {
    if (match.index !== lastIndex) {
      const unexpected = stripped.slice(lastIndex, match.index).trim();
      if (unexpected.length > 0) {
        throw new Error(`Malformed XML near: ${unexpected.slice(0, 60)}`);
      }
    }
    lastIndex = match.index + match[0].length;

    const current = stack[stack.length - 1];
    if (match[1] !== undefined) {
      current.text += match[1];
    } else if (match[2] !== undefined) {
      const closingTag = match[2];
      if (stack.length <= 1 || current.tag !== closingTag) {
        throw new Error(
          `Mismatched closing XML tag </${closingTag}> (expected </${current.tag}>).`,
        );
      }
      stack.pop();
    } else if (match[3] !== undefined) {
      const node = {
        tag: match[3],
        attrs: parseTagAttributes(match[4] ?? ''),
        children: [],
        text: '',
      };
      current.children.push(node);
      if (match[5] !== '/') {
        stack.push(node);
      }
    } else if (match[6] !== undefined) {
      current.text += decodeXmlEntities(match[6]);
    }
  }

  if (lastIndex < stripped.length) {
    const trailing = stripped.slice(lastIndex).trim();
    if (trailing.length > 0) {
      throw new Error(`Malformed trailing XML near: ${trailing.slice(0, 60)}`);
    }
  }

  if (stack.length !== 1) {
    throw new Error(`Unclosed XML tag <${stack[stack.length - 1].tag}>.`);
  }

  return root;
}

function parsePlistNode(node) {
  switch (node.tag) {
    case 'dict': {
      const result = {};
      for (let i = 0; i < node.children.length; i += 2) {
        const keyNode = node.children[i];
        const valueNode = node.children[i + 1];
        if (!keyNode || keyNode.tag !== 'key' || !valueNode) {
          throw new Error('Malformed plist <dict>: expected alternating <key> and value nodes.');
        }
        result[keyNode.text] = parsePlistNode(valueNode);
      }
      return result;
    }
    case 'array':
      return node.children.map(parsePlistNode);
    case 'string':
    case 'date':
    case 'data':
      return node.text;
    case 'true':
      return true;
    case 'false':
      return false;
    case 'integer': {
      const n = Number.parseInt(node.text.trim(), 10);
      if (!Number.isSafeInteger(n)) {
        throw new Error(`Invalid plist <integer>: "${node.text}"`);
      }
      return n;
    }
    case 'real': {
      const n = Number.parseFloat(node.text.trim());
      if (!Number.isFinite(n)) {
        throw new Error(`Invalid plist <real>: "${node.text}"`);
      }
      return n;
    }
    default:
      throw new Error(`Unsupported plist tag <${node.tag}>.`);
  }
}

export function parsePlistXml(xml) {
  const doc = parseXmlDocument(xml);
  const plistNode = doc.children.find((child) => child.tag === 'plist');
  if (!plistNode || plistNode.children.length === 0) {
    throw new Error('Invalid plist XML: missing <plist> root element or value.');
  }
  return parsePlistNode(plistNode.children[0]);
}

function sortedUniqueStrings(values) {
  if (!Array.isArray(values)) {
    return [];
  }
  return [...new Set(values.filter((v) => typeof v === 'string'))].sort();
}

function arraysEqual(a, b) {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

function normalizePem(pem) {
  return String(pem).replace(/\r\n/g, '\n').trim();
}

function expectedBuildChannel(variant, dogfoodOtaEnabled) {
  if (variant === 'development') {
    return 'development';
  }
  return dogfoodOtaEnabled ? 'dogfood' : 'release';
}

function validateExpectedRuntimeVersionFormat(expectedRuntimeVersion, contextLabel) {
  if (expectedRuntimeVersion === undefined) {
    return [];
  }
  if (
    typeof expectedRuntimeVersion !== 'string' ||
    !EXPECTED_RUNTIME_VERSION_PATTERN.test(expectedRuntimeVersion)
  ) {
    return [
      `${contextLabel} expectedRuntimeVersion must be a 40-character lowercase hexadecimal fingerprint hash (got ${JSON.stringify(expectedRuntimeVersion)})`,
    ];
  }
  return [];
}

function loadTestCertNormalizedPem(mobileRoot = DEFAULT_MOBILE_ROOT) {
  const testCertPath = path.resolve(mobileRoot, TEST_DOGFOOD_CERT_RELATIVE_PATH);
  if (!fs.existsSync(testCertPath)) {
    return null;
  }
  try {
    return normalizePem(fs.readFileSync(testCertPath, 'utf8'));
  } catch {
    return null;
  }
}

function validateEmbeddedCodeSigningCertPem(
  pem,
  contextLabel,
  { allowTestOtaConfig = false, expectedCertificatePem, mobileRoot = DEFAULT_MOBILE_ROOT } = {},
) {
  const errors = [];
  if (typeof pem !== 'string' || pem.trim().length === 0) {
    errors.push(`${contextLabel} must embed a non-empty code-signing certificate PEM`);
    return errors;
  }

  let cert;
  try {
    cert = validateCodeSigningCertificatePem(pem, contextLabel);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return errors;
  }

  const normalizedPem = normalizePem(pem);
  const testCertNorm = loadTestCertNormalizedPem(mobileRoot);
  const isTestCert =
    /NOT FOR PRODUCTION/i.test(cert.subject) ||
    (testCertNorm !== null && normalizedPem === testCertNorm);
  if (isTestCert && !allowTestOtaConfig) {
    errors.push(
      `${contextLabel} embeds test code-signing certificate ("${cert.subject}"); refusing without ${OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV}=1`,
    );
  }

  if (typeof expectedCertificatePem === 'string' && expectedCertificatePem.trim().length > 0) {
    if (normalizedPem !== normalizePem(expectedCertificatePem)) {
      errors.push(
        `${contextLabel} embedded code-signing certificate does not match expected certificate PEM`,
      );
    }
  }

  return errors;
}

function validateDogfoodUpdatesUrlValue(
  rawUrl,
  contextLabel,
  { allowTestOtaConfig = false, expectedUpdatesUrl = DEFAULT_DOGFOOD_UPDATES_URL } = {},
) {
  const errors = [];
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    errors.push(`${contextLabel} must set a non-empty HTTPS updates URL`);
    return errors;
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    errors.push(`${contextLabel} has invalid updates URL "${rawUrl}"`);
    return errors;
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    errors.push(`${contextLabel} updates URL must use HTTPS (got "${rawUrl}")`);
  }
  if (parsed.username || parsed.password) {
    errors.push(`${contextLabel} updates URL must not embed credentials (got "${rawUrl}")`);
  }
  if (rawUrl !== expectedUpdatesUrl) {
    errors.push(`${contextLabel} updates URL ("${rawUrl}") !== expected "${expectedUpdatesUrl}"`);
  }
  if (rawUrl !== DEFAULT_DOGFOOD_UPDATES_URL && !allowTestOtaConfig) {
    errors.push(
      `${contextLabel} non-default updates URL ("${rawUrl}") requires ${OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV}=1`,
    );
  }
  return errors;
}

function validateSigningMetadataObject(metadata, contextLabel) {
  const errors = [];
  if (!isPlainObject(metadata)) {
    errors.push(`${contextLabel} must be an object with keyid and alg`);
    return errors;
  }
  if (metadata.keyid !== DOGFOOD_CODE_SIGNING_METADATA.keyid) {
    errors.push(
      `${contextLabel} keyid ("${String(metadata.keyid)}") !== expected "${DOGFOOD_CODE_SIGNING_METADATA.keyid}"`,
    );
  }
  if (metadata.alg !== DOGFOOD_CODE_SIGNING_METADATA.alg) {
    errors.push(
      `${contextLabel} alg ("${String(metadata.alg)}") !== expected "${DOGFOOD_CODE_SIGNING_METADATA.alg}"`,
    );
  }
  return errors;
}

function validateNativeGitShaValue(
  actualSha,
  contextLabel,
  { dogfoodOtaEnabled = false, expectedGitSha } = {},
) {
  const errors = [];
  const hasActual = typeof actualSha === 'string' && actualSha.trim().length > 0;
  const normalizedExpected =
    typeof expectedGitSha === 'string' && expectedGitSha.trim().length > 0
      ? expectedGitSha.trim().toLowerCase()
      : null;

  if (dogfoodOtaEnabled) {
    if (!hasActual) {
      errors.push(
        `${contextLabel} is required (40-character hex commit SHA) on dogfood OTA builds`,
      );
      return errors;
    }
    const trimmed = actualSha.trim();
    if (!FULL_GIT_SHA_PATTERN.test(trimmed)) {
      errors.push(
        `${contextLabel} ("${trimmed}") must be a full 40-character hexadecimal commit SHA on dogfood OTA builds`,
      );
    } else if (normalizedExpected && trimmed.toLowerCase() !== normalizedExpected) {
      errors.push(
        `${contextLabel} ("${trimmed.toLowerCase()}") !== expected "${normalizedExpected}"`,
      );
    }
    return errors;
  }

  if (normalizedExpected) {
    if (!hasActual) {
      errors.push(`${contextLabel} is missing (expected "${normalizedExpected}")`);
    } else if (actualSha.trim().toLowerCase() !== normalizedExpected) {
      errors.push(
        `${contextLabel} ("${actualSha.trim().toLowerCase()}") !== expected "${normalizedExpected}"`,
      );
    }
  } else if (hasActual && !GIT_SHA_PATTERN.test(actualSha.trim())) {
    errors.push(`${contextLabel} ("${actualSha.trim()}") must be 7-40 hexadecimal characters`);
  }

  return errors;
}

export function parseAndroidStringsXml(xml) {
  const doc = parseXmlDocument(xml);
  const resourcesNode = doc.children.find((c) => c.tag === 'resources');
  if (!resourcesNode) {
    throw new Error('Android strings.xml is missing <resources> root element.');
  }
  const result = {};
  for (const child of resourcesNode.children) {
    if (child.tag === 'string' && typeof child.attrs.name === 'string') {
      result[child.attrs.name] = child.text;
    }
  }
  return result;
}

export function validateAndroidStringsXml(
  xml,
  {
    variant = 'production',
    dogfoodOtaEnabled = false,
    expectedGitSha,
    expectedRuntimeVersion,
  } = {},
) {
  const contextLabel = `${variant} Android strings.xml`;
  let strings;
  try {
    strings = parseAndroidStringsXml(xml);
  } catch (error) {
    return [
      `${contextLabel} parse error: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }

  const errors = [];
  if (dogfoodOtaEnabled && variant !== 'production') {
    errors.push(`${contextLabel} cannot enable dogfood OTA on variant "${variant}"`);
  }

  const expectedChannel = expectedBuildChannel(variant, dogfoodOtaEnabled);
  const actualChannel = strings[ANDROID_BUILD_CHANNEL_STRING_NAME];
  if (actualChannel !== expectedChannel) {
    errors.push(
      `${contextLabel} string "${ANDROID_BUILD_CHANNEL_STRING_NAME}" ("${String(actualChannel)}") !== expected "${expectedChannel}"`,
    );
  }

  errors.push(
    ...validateNativeGitShaValue(
      strings[ANDROID_NATIVE_GIT_SHA_STRING_NAME],
      `${contextLabel} string "${ANDROID_NATIVE_GIT_SHA_STRING_NAME}"`,
      { dogfoodOtaEnabled, expectedGitSha },
    ),
  );

  const hasRuntimeVersion = Object.prototype.hasOwnProperty.call(
    strings,
    ANDROID_RUNTIME_VERSION_STRING_NAME,
  );
  const runtimeVersionVal = strings[ANDROID_RUNTIME_VERSION_STRING_NAME];
  if (!dogfoodOtaEnabled) {
    if (hasRuntimeVersion) {
      errors.push(
        `${contextLabel} must not define "${ANDROID_RUNTIME_VERSION_STRING_NAME}" when dogfood OTA is disabled (got "${String(runtimeVersionVal)}")`,
      );
    }
  } else {
    if (
      !hasRuntimeVersion ||
      typeof runtimeVersionVal !== 'string' ||
      runtimeVersionVal.trim() === ''
    ) {
      errors.push(
        `${contextLabel} must define non-empty "${ANDROID_RUNTIME_VERSION_STRING_NAME}" when dogfood OTA is enabled`,
      );
    } else if (
      expectedRuntimeVersion &&
      runtimeVersionVal.trim() !== FINGERPRINT_RUNTIME_VERSION_SENTINEL &&
      runtimeVersionVal.trim() !== expectedRuntimeVersion
    ) {
      errors.push(
        `${contextLabel} "${ANDROID_RUNTIME_VERSION_STRING_NAME}" ("${runtimeVersionVal.trim()}") !== expected "${expectedRuntimeVersion}"`,
      );
    }
  }

  return errors;
}

function getAndroidAppMetaDataMap(appNode) {
  const map = new Map();
  for (const child of appNode.children) {
    if (child.tag !== 'meta-data') {
      continue;
    }
    const name = child.attrs['android:name'];
    if (!name) {
      continue;
    }
    const value =
      child.attrs['android:value'] !== undefined
        ? child.attrs['android:value']
        : child.attrs['android:resource'];
    map.set(name, value);
  }
  return map;
}

function resolveAndroidStringRef(rawValue, stringsMap) {
  if (typeof rawValue !== 'string') {
    return { value: rawValue, resolvedFromStrings: false, missingStringRef: null };
  }
  if (rawValue.startsWith('@string/')) {
    const key = rawValue.slice('@string/'.length);
    if (stringsMap) {
      if (Object.prototype.hasOwnProperty.call(stringsMap, key)) {
        return { value: stringsMap[key], resolvedFromStrings: true, missingStringRef: null };
      }
      return { value: undefined, resolvedFromStrings: false, missingStringRef: key };
    }
  }
  return { value: rawValue, resolvedFromStrings: false, missingStringRef: null };
}

export function extractAndroidRuntimeVersion({
  manifestXml,
  stringsXml,
  fingerprintFileContents,
} = {}) {
  const errors = [];
  if (typeof manifestXml !== 'string' || manifestXml.trim().length === 0) {
    return { runtimeVersion: null, source: null, errors: ['AndroidManifest.xml is required'] };
  }
  let doc;
  try {
    doc = parseXmlDocument(manifestXml);
  } catch (error) {
    return {
      runtimeVersion: null,
      source: null,
      errors: [
        `AndroidManifest.xml parse error: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  const manifestNode = doc.children.find((c) => c.tag === 'manifest');
  const appNode = manifestNode?.children.find((c) => c.tag === 'application');
  if (!appNode) {
    return {
      runtimeVersion: null,
      source: null,
      errors: ['AndroidManifest.xml is missing <application> element'],
    };
  }

  let stringsMap = null;
  if (typeof stringsXml === 'string') {
    try {
      stringsMap = parseAndroidStringsXml(stringsXml);
    } catch (error) {
      return {
        runtimeVersion: null,
        source: null,
        errors: [
          `Android strings.xml parse error: ${error instanceof Error ? error.message : String(error)}`,
        ],
      };
    }
  }

  const metaData = getAndroidAppMetaDataMap(appNode);
  const rawRv = metaData.get(ANDROID_UPDATES_META_KEYS.RUNTIME_VERSION);
  if (typeof rawRv !== 'string' || rawRv.trim() === '') {
    return {
      runtimeVersion: null,
      source: null,
      errors: [`AndroidManifest.xml is missing ${ANDROID_UPDATES_META_KEYS.RUNTIME_VERSION}`],
    };
  }

  const resolved = resolveAndroidStringRef(rawRv, stringsMap);
  if (resolved.missingStringRef) {
    return {
      runtimeVersion: null,
      source: null,
      errors: [
        `AndroidManifest.xml ${ANDROID_UPDATES_META_KEYS.RUNTIME_VERSION} references missing @string/${resolved.missingStringRef}`,
      ],
    };
  }
  const value = typeof resolved.value === 'string' ? resolved.value.trim() : '';
  if (!value) {
    return {
      runtimeVersion: null,
      source: null,
      errors: [`Android ${ANDROID_UPDATES_META_KEYS.RUNTIME_VERSION} resolved to empty string`],
    };
  }
  if (value.startsWith('@string/')) {
    return {
      runtimeVersion: null,
      source: null,
      errors: [
        `Android ${ANDROID_UPDATES_META_KEYS.RUNTIME_VERSION} ("${value}") requires strings.xml to resolve`,
      ],
    };
  }
  if (value === FINGERPRINT_RUNTIME_VERSION_SENTINEL) {
    const trimmedFp =
      typeof fingerprintFileContents === 'string' ? fingerprintFileContents.trim() : '';
    if (!trimmedFp) {
      errors.push(
        `Android ${ANDROID_UPDATES_META_KEYS.RUNTIME_VERSION} is "${FINGERPRINT_RUNTIME_VERSION_SENTINEL}" but base/assets/fingerprint contents are missing or empty`,
      );
      return { runtimeVersion: null, source: null, errors };
    }
    return { runtimeVersion: trimmedFp, source: 'fingerprint-file', errors: [] };
  }
  return {
    runtimeVersion: value,
    source: resolved.resolvedFromStrings ? 'strings' : 'manifest',
    errors: [],
  };
}

export function validateIosExpoPlistXml(
  xml,
  {
    variant = 'production',
    dogfoodOtaEnabled = false,
    allowTestOtaConfig = false,
    expectedUpdatesUrl = DEFAULT_DOGFOOD_UPDATES_URL,
    expectedCertificatePem,
    expectedRuntimeVersion,
    resolvedFingerprintFromFile,
    isArchive = false,
    mobileRoot = DEFAULT_MOBILE_ROOT,
  } = {},
) {
  const contextLabel = `${variant} iOS Expo.plist`;
  let plist;
  try {
    plist = parsePlistXml(xml);
  } catch (error) {
    return [
      `${contextLabel} parse error: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
  if (!isPlainObject(plist)) {
    return [`${contextLabel} root element must be a <dict>`];
  }

  const errors = [];
  if (dogfoodOtaEnabled && variant !== 'production') {
    errors.push(`${contextLabel} cannot enable dogfood OTA on variant "${variant}"`);
  }

  if (!dogfoodOtaEnabled) {
    if (plist.EXUpdatesEnabled !== false) {
      errors.push(
        `${contextLabel} must set EXUpdatesEnabled = false when dogfood OTA is disabled (got ${JSON.stringify(plist.EXUpdatesEnabled)})`,
      );
    }
    if (plist.EXUpdatesCheckOnLaunch !== 'NEVER') {
      errors.push(
        `${contextLabel} must set EXUpdatesCheckOnLaunch = "NEVER" when dogfood OTA is disabled (got ${JSON.stringify(plist.EXUpdatesCheckOnLaunch)})`,
      );
    }
    for (const forbiddenKey of [
      'EXUpdatesURL',
      'EXUpdatesCodeSigningCertificate',
      'EXUpdatesCodeSigningMetadata',
      'EXUpdatesRuntimeVersion',
    ]) {
      if (Object.prototype.hasOwnProperty.call(plist, forbiddenKey)) {
        errors.push(`${contextLabel} must not set ${forbiddenKey} when dogfood OTA is disabled`);
      }
    }
    return errors;
  }

  // Dogfood OTA enabled
  if (plist.EXUpdatesEnabled !== true) {
    errors.push(
      `${contextLabel} must set EXUpdatesEnabled = true when dogfood OTA is enabled (got ${JSON.stringify(plist.EXUpdatesEnabled)})`,
    );
  }
  if (plist.EXUpdatesCheckOnLaunch !== 'ERROR_RECOVERY_ONLY') {
    errors.push(
      `${contextLabel} must set EXUpdatesCheckOnLaunch = "ERROR_RECOVERY_ONLY" (got ${JSON.stringify(plist.EXUpdatesCheckOnLaunch)})`,
    );
  }
  if (plist.EXUpdatesLaunchWaitMs !== 0) {
    errors.push(
      `${contextLabel} must set EXUpdatesLaunchWaitMs = 0 (got ${JSON.stringify(plist.EXUpdatesLaunchWaitMs)})`,
    );
  }
  if (
    Object.prototype.hasOwnProperty.call(plist, 'EXUpdatesDisableAntiBrickingMeasures') &&
    plist.EXUpdatesDisableAntiBrickingMeasures !== false
  ) {
    errors.push(
      `${contextLabel} must keep EXUpdatesDisableAntiBrickingMeasures absent or false (got ${JSON.stringify(plist.EXUpdatesDisableAntiBrickingMeasures)})`,
    );
  }
  if (Object.prototype.hasOwnProperty.call(plist, 'EXUpdatesRequestHeaders')) {
    if (
      !isPlainObject(plist.EXUpdatesRequestHeaders) ||
      Object.keys(plist.EXUpdatesRequestHeaders).length > 0
    ) {
      errors.push(
        `${contextLabel} must keep EXUpdatesRequestHeaders absent or empty (got ${JSON.stringify(plist.EXUpdatesRequestHeaders)})`,
      );
    }
  }

  errors.push(...validateExpectedRuntimeVersionFormat(expectedRuntimeVersion, contextLabel));
  if (isArchive && expectedRuntimeVersion === undefined) {
    errors.push(
      `${contextLabel} dogfood archive verification requires expectedRuntimeVersion (--expected-runtime-version)`,
    );
  }

  errors.push(
    ...validateDogfoodUpdatesUrlValue(plist.EXUpdatesURL, `${contextLabel} EXUpdatesURL`, {
      allowTestOtaConfig,
      expectedUpdatesUrl,
    }),
  );
  errors.push(
    ...validateEmbeddedCodeSigningCertPem(
      plist.EXUpdatesCodeSigningCertificate,
      `${contextLabel} EXUpdatesCodeSigningCertificate`,
      {
        allowTestOtaConfig,
        expectedCertificatePem,
        mobileRoot,
      },
    ),
  );
  errors.push(
    ...validateSigningMetadataObject(
      plist.EXUpdatesCodeSigningMetadata,
      `${contextLabel} EXUpdatesCodeSigningMetadata`,
    ),
  );

  const rawRuntimeVersion = plist.EXUpdatesRuntimeVersion;
  if (typeof rawRuntimeVersion !== 'string' || rawRuntimeVersion.trim().length === 0) {
    errors.push(`${contextLabel} must set non-empty EXUpdatesRuntimeVersion`);
  } else {
    const trimmedRv = rawRuntimeVersion.trim();
    if (trimmedRv === FINGERPRINT_RUNTIME_VERSION_SENTINEL) {
      const trimmedFp =
        typeof resolvedFingerprintFromFile === 'string' ? resolvedFingerprintFromFile.trim() : '';
      if (isArchive && !trimmedFp) {
        errors.push(
          `${contextLabel} EXUpdatesRuntimeVersion is "${FINGERPRINT_RUNTIME_VERSION_SENTINEL}" but archived EXUpdates.bundle/fingerprint is missing or empty`,
        );
      } else if (expectedRuntimeVersion) {
        if (!trimmedFp) {
          errors.push(
            `${contextLabel} EXUpdatesRuntimeVersion is "${FINGERPRINT_RUNTIME_VERSION_SENTINEL}" and cannot be verified against expected "${expectedRuntimeVersion}" without EXUpdates.bundle/fingerprint`,
          );
        } else if (trimmedFp !== expectedRuntimeVersion) {
          errors.push(
            `${contextLabel} archived EXUpdatesRuntimeVersion ("${trimmedFp}") !== expected "${expectedRuntimeVersion}"`,
          );
        }
      }
    } else if (expectedRuntimeVersion && trimmedRv !== expectedRuntimeVersion) {
      errors.push(
        `${contextLabel} EXUpdatesRuntimeVersion ("${trimmedRv}") !== expected "${expectedRuntimeVersion}"`,
      );
    }
  }

  return errors;
}

export function validatePrebuiltAndroidManifestXml(
  xml,
  {
    variant = 'production',
    isMergedManifest = false,
    applicationId,
    dogfoodOtaEnabled = false,
    allowTestOtaConfig = false,
    expectedUpdatesUrl = DEFAULT_DOGFOOD_UPDATES_URL,
    expectedCertificatePem,
    expectedGitSha,
    expectedRuntimeVersion,
    stringsXml,
    fingerprintFileContents,
    mobileRoot = DEFAULT_MOBILE_ROOT,
  } = {},
) {
  const errors = [];
  let doc;
  try {
    doc = parseXmlDocument(xml);
  } catch (error) {
    return [
      `${variant} prebuilt AndroidManifest.xml parse error: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }

  const manifestNode = doc.children.find((c) => c.tag === 'manifest');
  if (!manifestNode) {
    return [`${variant} prebuilt AndroidManifest.xml is missing <manifest> root element`];
  }

  const blockedSet = new Set(ANDROID_BLOCKED_PERMISSIONS);
  const allowedFgsPerms = new Set(ALLOWED_ANDROID_FOREGROUND_SERVICE_PERMISSIONS);
  const removedBlocked = new Set();
  const activePermissions = new Set();

  for (const child of manifestNode.children) {
    if (child.tag !== 'uses-permission' && child.tag !== 'uses-permission-sdk-23') {
      continue;
    }
    const name = child.attrs['android:name'];
    if (!name) continue;

    const isRemoved = child.attrs['tools:node'] === 'remove';
    if (blockedSet.has(name)) {
      if (isRemoved) {
        if (child.tag === 'uses-permission') {
          removedBlocked.add(name);
        }
      } else {
        errors.push(
          `${variant} prebuilt AndroidManifest.xml must not request banned permission "${name}" (via <${child.tag}>)`,
        );
      }
      continue;
    }

    if (!isRemoved) {
      activePermissions.add(name);
      if (name.startsWith('android.permission.FOREGROUND_SERVICE_') && !allowedFgsPerms.has(name)) {
        errors.push(
          `${variant} prebuilt AndroidManifest.xml declares unexpected foreground service permission "${name}"`,
        );
      }
    }
  }

  if (!isMergedManifest) {
    for (const permission of ANDROID_BLOCKED_PERMISSIONS) {
      if (!removedBlocked.has(permission)) {
        errors.push(
          `${variant} prebuilt AndroidManifest.xml must block "${permission}" with tools:node="remove"`,
        );
      }
    }
  }

  for (const permission of ANDROID_REQUIRED_PERMISSIONS) {
    if (!activePermissions.has(permission)) {
      errors.push(
        `${variant} prebuilt AndroidManifest.xml is missing required permission "${permission}"`,
      );
    }
  }

  const appNode = manifestNode.children.find((c) => c.tag === 'application');
  if (!appNode) {
    errors.push(`${variant} prebuilt AndroidManifest.xml is missing <application> element`);
    return errors;
  }

  if (appNode.attrs['android:allowBackup'] !== 'false') {
    errors.push(`${variant} prebuilt AndroidManifest.xml must set android:allowBackup="false"`);
  }
  if (appNode.attrs['android:gwpAsanMode'] !== ANDROID_GWP_ASAN_MODE) {
    errors.push(
      `${variant} prebuilt AndroidManifest.xml must set android:gwpAsanMode="${ANDROID_GWP_ASAN_MODE}"`,
    );
  }
  if (variant === 'production' && appNode.attrs['android:usesCleartextTraffic'] !== 'false') {
    errors.push(
      'production prebuilt AndroidManifest.xml must set android:usesCleartextTraffic="false"',
    );
  }

  const services = appNode.children.filter((c) => c.tag === 'service');
  let sawAudioForegroundService = false;
  let pushServiceNode = null;

  for (const service of services) {
    const serviceName = service.attrs['android:name'] ?? '';
    const fgsType = service.attrs['android:foregroundServiceType'];

    if (fgsType !== undefined) {
      const expectedType = EXPECTED_ANDROID_FOREGROUND_SERVICES[serviceName];
      if (!expectedType) {
        errors.push(
          `${variant} prebuilt AndroidManifest.xml declares unexpected foreground service "${serviceName}" (foregroundServiceType="${fgsType}")`,
        );
      } else if (fgsType !== expectedType) {
        errors.push(
          `${variant} prebuilt AndroidManifest.xml foreground service "${serviceName}" has foregroundServiceType="${fgsType}", expected "${expectedType}"`,
        );
      } else if (serviceName === 'expo.modules.audio.service.AudioControlsService') {
        sawAudioForegroundService = true;
      }
    }

    if (serviceName === ANDROID_PUSH_SERVICE_NAME) {
      pushServiceNode = service;
    }
  }

  if (!sawAudioForegroundService) {
    errors.push(
      `${variant} prebuilt AndroidManifest.xml must declare expo.modules.audio.service.AudioControlsService with android:foregroundServiceType="mediaPlayback"`,
    );
  }

  if (!pushServiceNode) {
    errors.push(
      `${variant} prebuilt AndroidManifest.xml must declare ${ANDROID_PUSH_SERVICE_NAME}`,
    );
  } else {
    if (pushServiceNode.attrs['android:exported'] !== 'false') {
      errors.push(
        `${variant} prebuilt AndroidManifest.xml must declare ${ANDROID_PUSH_SERVICE_NAME} with android:exported="false"`,
      );
    }

    const intentFilters = pushServiceNode.children.filter((c) => c.tag === 'intent-filter');
    const hasPriorityZeroMessagingFilter = intentFilters.some(
      (filter) =>
        filter.attrs['android:priority'] === String(ANDROID_PUSH_SERVICE_PRIORITY) &&
        filter.children.some(
          (child) =>
            child.tag === 'action' &&
            child.attrs['android:name'] === ANDROID_FIREBASE_MESSAGING_ACTION,
        ),
    );
    if (!hasPriorityZeroMessagingFilter) {
      errors.push(
        `${variant} prebuilt AndroidManifest.xml ${ANDROID_PUSH_SERVICE_NAME} must declare ${ANDROID_FIREBASE_MESSAGING_ACTION} intent-filter at android:priority="${ANDROID_PUSH_SERVICE_PRIORITY}"`,
      );
    }
  }

  const activities = appNode.children.filter((c) => c.tag === 'activity');
  for (const actionName of ANDROID_MAILTO_INTENT_ACTIONS) {
    const hasMailtoIntentFilter = activities.some((activity) =>
      activity.children
        .filter((c) => c.tag === 'intent-filter')
        .some(
          (filter) =>
            filter.children.some(
              (child) => child.tag === 'action' && child.attrs['android:name'] === actionName,
            ) &&
            filter.children.some(
              (child) => child.tag === 'data' && child.attrs['android:scheme'] === 'mailto',
            ) &&
            filter.children.some(
              (child) =>
                child.tag === 'category' &&
                child.attrs['android:name'] === 'android.intent.category.DEFAULT',
            ) &&
            filter.children.some(
              (child) =>
                child.tag === 'category' &&
                child.attrs['android:name'] === 'android.intent.category.BROWSABLE',
            ),
        ),
    );
    if (!hasMailtoIntentFilter) {
      errors.push(
        `${variant} prebuilt AndroidManifest.xml must declare ${actionName} intent-filter for mailto: (DEFAULT + BROWSABLE)`,
      );
    }
  }

  for (const mimeType of ANDROID_IMPORT_MIME_TYPES) {
    const hasMimeFilter = activities.some((activity) =>
      activity.children
        .filter((c) => c.tag === 'intent-filter')
        .some(
          (filter) =>
            filter.children.some(
              (child) =>
                child.tag === 'action' &&
                child.attrs['android:name'] === 'android.intent.action.VIEW',
            ) &&
            filter.children.some(
              (child) => child.tag === 'data' && child.attrs['android:mimeType'] === mimeType,
            ) &&
            filter.children.some(
              (child) =>
                child.tag === 'category' &&
                child.attrs['android:name'] === 'android.intent.category.DEFAULT',
            ),
        ),
    );
    if (!hasMimeFilter) {
      errors.push(
        `${variant} prebuilt AndroidManifest.xml must declare ACTION_VIEW intent-filter for MIME type "${mimeType}"`,
      );
    }
  }

  for (const scheme of ANDROID_WEBCAL_SCHEMES) {
    const hasWebcalFilter = activities.some((activity) =>
      activity.children
        .filter((c) => c.tag === 'intent-filter')
        .some(
          (filter) =>
            filter.children.some(
              (child) =>
                child.tag === 'action' &&
                child.attrs['android:name'] === 'android.intent.action.VIEW',
            ) &&
            filter.children.some(
              (child) => child.tag === 'data' && child.attrs['android:scheme'] === scheme,
            ) &&
            filter.children.some(
              (child) =>
                child.tag === 'category' &&
                child.attrs['android:name'] === 'android.intent.category.DEFAULT',
            ) &&
            filter.children.some(
              (child) =>
                child.tag === 'category' &&
                child.attrs['android:name'] === 'android.intent.category.BROWSABLE',
            ),
        ),
    );
    if (!hasWebcalFilter) {
      errors.push(
        `${variant} prebuilt AndroidManifest.xml must declare ACTION_VIEW intent-filter for ${scheme}:// (DEFAULT + BROWSABLE)`,
      );
    }
  }

  if (isMergedManifest) {
    errors.push(
      ...validateAndroidShareActivityInAppNode(appNode, `${variant} merged AndroidManifest.xml`),
    );
    const expectedAuthorities = applicationId
      ? [`${applicationId}.documents`, '${applicationId}.documents']
      : [
          variant === 'development'
            ? 'com.tumbleweedlabs.outpost.dev.documents'
            : 'com.tumbleweedlabs.outpost.documents',
          '${applicationId}.documents',
        ];
    errors.push(
      ...validateAndroidDocumentsProviderInAppNode(
        appNode,
        `${variant} merged AndroidManifest.xml`,
        { expectedAuthorities },
      ),
    );
  }

  // Expo Updates and Outpost build provenance <meta-data> checks
  const metaContext = `${variant} ${isMergedManifest ? 'merged' : 'prebuilt'} AndroidManifest.xml`;
  if (dogfoodOtaEnabled && variant !== 'production') {
    errors.push(`${metaContext} cannot enable dogfood OTA on variant "${variant}"`);
  }

  let stringsMap = null;
  if (typeof stringsXml === 'string') {
    try {
      stringsMap = parseAndroidStringsXml(stringsXml);
    } catch (error) {
      errors.push(
        `${metaContext} strings.xml parse error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const metaData = getAndroidAppMetaDataMap(appNode);

  // Build provenance: BUILD_CHANNEL & NATIVE_GIT_SHA
  const expectedChannel = expectedBuildChannel(variant, dogfoodOtaEnabled);
  const rawBuildChannel = metaData.get(ANDROID_BUILD_CHANNEL_META_KEY);
  const expectedChannelRef = `@string/${ANDROID_BUILD_CHANNEL_STRING_NAME}`;
  if (rawBuildChannel === undefined) {
    errors.push(
      `${metaContext} is missing <meta-data android:name="${ANDROID_BUILD_CHANNEL_META_KEY}">`,
    );
  } else {
    const resolvedChannel = resolveAndroidStringRef(rawBuildChannel, stringsMap);
    if (resolvedChannel.missingStringRef) {
      errors.push(
        `${metaContext} ${ANDROID_BUILD_CHANNEL_META_KEY} references missing @string/${resolvedChannel.missingStringRef}`,
      );
    } else if (
      resolvedChannel.value !== expectedChannel &&
      !(stringsMap === null && resolvedChannel.value === expectedChannelRef)
    ) {
      errors.push(
        `${metaContext} ${ANDROID_BUILD_CHANNEL_META_KEY} ("${String(resolvedChannel.value)}") !== expected "${expectedChannel}"`,
      );
    }
  }

  const rawNativeSha = metaData.get(ANDROID_NATIVE_GIT_SHA_META_KEY);
  const expectedShaRef = `@string/${ANDROID_NATIVE_GIT_SHA_STRING_NAME}`;
  if (rawNativeSha === undefined) {
    if (dogfoodOtaEnabled || expectedGitSha) {
      errors.push(
        `${metaContext} is missing <meta-data android:name="${ANDROID_NATIVE_GIT_SHA_META_KEY}">`,
      );
    }
  } else {
    const resolvedSha = resolveAndroidStringRef(rawNativeSha, stringsMap);
    if (resolvedSha.missingStringRef) {
      errors.push(
        `${metaContext} ${ANDROID_NATIVE_GIT_SHA_META_KEY} references missing @string/${resolvedSha.missingStringRef}`,
      );
    } else if (!(stringsMap === null && resolvedSha.value === expectedShaRef && !expectedGitSha)) {
      errors.push(
        ...validateNativeGitShaValue(
          resolvedSha.value,
          `${metaContext} ${ANDROID_NATIVE_GIT_SHA_META_KEY}`,
          { dogfoodOtaEnabled, expectedGitSha },
        ),
      );
    }
  }

  // Expo Updates <meta-data>
  const enabledMeta = metaData.get(ANDROID_UPDATES_META_KEYS.ENABLED);
  const checkOnLaunchMeta = metaData.get(ANDROID_UPDATES_META_KEYS.CHECK_ON_LAUNCH);
  const launchWaitMeta = metaData.get(ANDROID_UPDATES_META_KEYS.LAUNCH_WAIT_MS);
  const urlMeta = metaData.get(ANDROID_UPDATES_META_KEYS.UPDATE_URL);
  const certMeta = metaData.get(ANDROID_UPDATES_META_KEYS.CODE_SIGNING_CERTIFICATE);
  const signingMeta = metaData.get(ANDROID_UPDATES_META_KEYS.CODE_SIGNING_METADATA);
  const runtimeVersionMeta = metaData.get(ANDROID_UPDATES_META_KEYS.RUNTIME_VERSION);

  if (!dogfoodOtaEnabled) {
    if (enabledMeta !== 'false') {
      errors.push(
        `${metaContext} must set ${ANDROID_UPDATES_META_KEYS.ENABLED}="false" when dogfood OTA is disabled (got "${String(enabledMeta)}")`,
      );
    }
    if (checkOnLaunchMeta !== 'NEVER') {
      errors.push(
        `${metaContext} must set ${ANDROID_UPDATES_META_KEYS.CHECK_ON_LAUNCH}="NEVER" when dogfood OTA is disabled (got "${String(checkOnLaunchMeta)}")`,
      );
    }
    for (const [labelKey, actualVal] of [
      [ANDROID_UPDATES_META_KEYS.UPDATE_URL, urlMeta],
      [ANDROID_UPDATES_META_KEYS.CODE_SIGNING_CERTIFICATE, certMeta],
      [ANDROID_UPDATES_META_KEYS.CODE_SIGNING_METADATA, signingMeta],
      [ANDROID_UPDATES_META_KEYS.RUNTIME_VERSION, runtimeVersionMeta],
    ]) {
      if (actualVal !== undefined) {
        errors.push(`${metaContext} must not set ${labelKey} when dogfood OTA is disabled`);
      }
    }
  } else {
    if (enabledMeta !== 'true') {
      errors.push(
        `${metaContext} must set ${ANDROID_UPDATES_META_KEYS.ENABLED}="true" when dogfood OTA is enabled (got "${String(enabledMeta)}")`,
      );
    }
    if (checkOnLaunchMeta !== 'ERROR_RECOVERY_ONLY') {
      errors.push(
        `${metaContext} must set ${ANDROID_UPDATES_META_KEYS.CHECK_ON_LAUNCH}="ERROR_RECOVERY_ONLY" (got "${String(checkOnLaunchMeta)}")`,
      );
    }
    if (launchWaitMeta !== '0') {
      errors.push(
        `${metaContext} must set ${ANDROID_UPDATES_META_KEYS.LAUNCH_WAIT_MS}="0" (got "${String(launchWaitMeta)}")`,
      );
    }
    const disableAntiBrickingMeta = metaData.get(
      ANDROID_UPDATES_META_KEYS.DISABLE_ANTI_BRICKING_MEASURES,
    );
    if (disableAntiBrickingMeta !== undefined && disableAntiBrickingMeta !== 'false') {
      errors.push(
        `${metaContext} must keep ${ANDROID_UPDATES_META_KEYS.DISABLE_ANTI_BRICKING_MEASURES} absent or "false" (got "${String(disableAntiBrickingMeta)}")`,
      );
    }
    const requestHeadersMeta = metaData.get(ANDROID_UPDATES_META_KEYS.REQUEST_HEADERS);
    if (requestHeadersMeta !== undefined) {
      let parsedHeaders;
      try {
        parsedHeaders = JSON.parse(requestHeadersMeta);
      } catch (error) {
        errors.push(
          `${metaContext} ${ANDROID_UPDATES_META_KEYS.REQUEST_HEADERS} JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (
        parsedHeaders !== undefined &&
        (!isPlainObject(parsedHeaders) || Object.keys(parsedHeaders).length > 0)
      ) {
        errors.push(
          `${metaContext} must keep ${ANDROID_UPDATES_META_KEYS.REQUEST_HEADERS} absent or empty "{}" (got ${JSON.stringify(parsedHeaders)})`,
        );
      }
    }
    errors.push(...validateExpectedRuntimeVersionFormat(expectedRuntimeVersion, metaContext));
    errors.push(
      ...validateDogfoodUpdatesUrlValue(
        urlMeta,
        `${metaContext} ${ANDROID_UPDATES_META_KEYS.UPDATE_URL}`,
        {
          allowTestOtaConfig,
          expectedUpdatesUrl,
        },
      ),
    );

    const resolvedCert = resolveAndroidStringRef(certMeta, stringsMap);
    if (resolvedCert.missingStringRef) {
      errors.push(
        `${metaContext} ${ANDROID_UPDATES_META_KEYS.CODE_SIGNING_CERTIFICATE} references missing @string/${resolvedCert.missingStringRef}`,
      );
    } else {
      errors.push(
        ...validateEmbeddedCodeSigningCertPem(
          resolvedCert.value,
          `${metaContext} ${ANDROID_UPDATES_META_KEYS.CODE_SIGNING_CERTIFICATE}`,
          {
            allowTestOtaConfig,
            expectedCertificatePem,
            mobileRoot,
          },
        ),
      );
    }

    if (typeof signingMeta !== 'string' || signingMeta.trim().length === 0) {
      errors.push(`${metaContext} is missing ${ANDROID_UPDATES_META_KEYS.CODE_SIGNING_METADATA}`);
    } else {
      let parsedSigningMeta;
      try {
        parsedSigningMeta = JSON.parse(signingMeta);
      } catch (error) {
        errors.push(
          `${metaContext} ${ANDROID_UPDATES_META_KEYS.CODE_SIGNING_METADATA} JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (parsedSigningMeta !== undefined) {
        errors.push(
          ...validateSigningMetadataObject(
            parsedSigningMeta,
            `${metaContext} ${ANDROID_UPDATES_META_KEYS.CODE_SIGNING_METADATA}`,
          ),
        );
      }
    }

    if (runtimeVersionMeta === undefined || String(runtimeVersionMeta).trim() === '') {
      errors.push(`${metaContext} is missing ${ANDROID_UPDATES_META_KEYS.RUNTIME_VERSION}`);
    } else {
      const resolvedRv = resolveAndroidStringRef(runtimeVersionMeta, stringsMap);
      if (resolvedRv.missingStringRef) {
        errors.push(
          `${metaContext} ${ANDROID_UPDATES_META_KEYS.RUNTIME_VERSION} references missing @string/${resolvedRv.missingStringRef}`,
        );
      } else {
        const rvValue = typeof resolvedRv.value === 'string' ? resolvedRv.value.trim() : '';
        if (rvValue === FINGERPRINT_RUNTIME_VERSION_SENTINEL) {
          const fpValue =
            typeof fingerprintFileContents === 'string' ? fingerprintFileContents.trim() : '';
          if (expectedRuntimeVersion) {
            if (!fpValue) {
              errors.push(
                `${metaContext} ${ANDROID_UPDATES_META_KEYS.RUNTIME_VERSION} is "${FINGERPRINT_RUNTIME_VERSION_SENTINEL}" and cannot verify parity against expected "${expectedRuntimeVersion}" without base/assets/fingerprint`,
              );
            } else if (fpValue !== expectedRuntimeVersion) {
              errors.push(
                `${metaContext} archived runtimeVersion ("${fpValue}") !== expected "${expectedRuntimeVersion}"`,
              );
            }
          }
        } else if (rvValue.startsWith('@string/') && stringsMap === null) {
          if (expectedRuntimeVersion) {
            errors.push(
              `${metaContext} ${ANDROID_UPDATES_META_KEYS.RUNTIME_VERSION} ("${rvValue}") cannot verify parity against expected "${expectedRuntimeVersion}" without strings.xml`,
            );
          }
        } else if (expectedRuntimeVersion && rvValue !== expectedRuntimeVersion) {
          errors.push(
            `${metaContext} ${ANDROID_UPDATES_META_KEYS.RUNTIME_VERSION} ("${rvValue}") !== expected "${expectedRuntimeVersion}"`,
          );
        }
      }
    }
  }

  return errors;
}

export function validatePrebuiltAndroidDir({
  androidDir,
  identity,
  requireGoogleServices = false,
  mergedManifestPath,
  stringsXmlPath,
  fingerprintFilePath,
  shareModuleManifestPath,
  documentsProviderModuleManifestPath,
  dogfoodOtaEnabled = false,
  allowTestOtaConfig = false,
  expectedUpdatesUrl = DEFAULT_DOGFOOD_UPDATES_URL,
  expectedCertificatePem,
  expectedGitSha,
  expectedRuntimeVersion,
  mobileRoot = DEFAULT_MOBILE_ROOT,
}) {
  const errors = [];
  const effectiveStringsPath =
    stringsXmlPath ?? path.join(androidDir, 'app', 'src', 'main', 'res', 'values', 'strings.xml');
  let stringsXml;
  if (!fs.existsSync(effectiveStringsPath)) {
    errors.push(`Prebuilt Android strings.xml not found at "${effectiveStringsPath}"`);
  } else {
    stringsXml = fs.readFileSync(effectiveStringsPath, 'utf8');
    errors.push(
      ...validateAndroidStringsXml(stringsXml, {
        variant: identity.variant,
        dogfoodOtaEnabled,
        expectedGitSha,
        expectedRuntimeVersion,
      }),
    );
  }

  let fingerprintFileContents;
  if (fingerprintFilePath) {
    if (!fs.existsSync(fingerprintFilePath)) {
      errors.push(`Android fingerprint file not found at "${fingerprintFilePath}"`);
    } else {
      fingerprintFileContents = fs.readFileSync(fingerprintFilePath, 'utf8');
    }
  }

  const otaManifestOpts = {
    dogfoodOtaEnabled,
    allowTestOtaConfig,
    expectedUpdatesUrl,
    expectedCertificatePem,
    expectedGitSha,
    expectedRuntimeVersion,
    stringsXml,
    fingerprintFileContents,
    mobileRoot,
  };

  const manifestPath = path.join(androidDir, 'app', 'src', 'main', 'AndroidManifest.xml');
  if (!fs.existsSync(manifestPath)) {
    errors.push(`Prebuilt AndroidManifest.xml not found at "${manifestPath}"`);
  } else {
    const xml = fs.readFileSync(manifestPath, 'utf8');
    errors.push(
      ...validatePrebuiltAndroidManifestXml(xml, {
        variant: identity.variant,
        isMergedManifest: false,
        ...otaManifestOpts,
      }),
    );
  }

  if (shareModuleManifestPath) {
    if (!fs.existsSync(shareModuleManifestPath)) {
      errors.push(`Android outpost-share manifest not found at "${shareModuleManifestPath}"`);
    } else {
      const shareXml = fs.readFileSync(shareModuleManifestPath, 'utf8');
      errors.push(
        ...validateAndroidShareModuleManifestXml(shareXml, {
          variant: identity.variant,
        }),
      );
    }
  }

  if (documentsProviderModuleManifestPath) {
    if (!fs.existsSync(documentsProviderModuleManifestPath)) {
      errors.push(
        `Android outpost-documents-provider manifest not found at "${documentsProviderModuleManifestPath}"`,
      );
    } else {
      const docsXml = fs.readFileSync(documentsProviderModuleManifestPath, 'utf8');
      errors.push(
        ...validateAndroidDocumentsProviderModuleManifestXml(docsXml, {
          variant: identity.variant,
        }),
      );
    }
  }

  if (mergedManifestPath) {
    if (!fs.existsSync(mergedManifestPath)) {
      errors.push(`Merged AndroidManifest.xml not found at "${mergedManifestPath}"`);
    } else {
      const mergedXml = fs.readFileSync(mergedManifestPath, 'utf8');
      errors.push(
        ...validatePrebuiltAndroidManifestXml(mergedXml, {
          variant: identity.variant,
          isMergedManifest: true,
          applicationId: identity.android.applicationId,
          ...otaManifestOpts,
        }),
      );
    }
  }

  const googleServicesPath = path.join(androidDir, ANDROID_GOOGLE_SERVICES_DEST_RELATIVE_PATH);
  if (fs.existsSync(googleServicesPath)) {
    try {
      validateGoogleServicesJson(
        fs.readFileSync(googleServicesPath, 'utf8'),
        identity.android.applicationId,
      );
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  } else if (requireGoogleServices) {
    errors.push(
      `Release Android prebuild is missing ${ANDROID_GOOGLE_SERVICES_DEST_RELATIVE_PATH} (required when OUTPOST_REQUIRE_GOOGLE_SERVICES=1)`,
    );
  }

  if (requireGoogleServices) {
    const projectGradlePath = path.join(androidDir, 'build.gradle');
    if (!fs.existsSync(projectGradlePath)) {
      errors.push(`Android project build.gradle not found at "${projectGradlePath}"`);
    } else {
      const projectGradle = fs.readFileSync(projectGradlePath, 'utf8');
      if (!projectGradle.includes(ANDROID_GOOGLE_SERVICES_CLASSPATH)) {
        errors.push(
          `Android project build.gradle must register ${ANDROID_GOOGLE_SERVICES_CLASSPATH} classpath when OUTPOST_REQUIRE_GOOGLE_SERVICES=1`,
        );
      }
    }

    const appGradlePath = path.join(androidDir, 'app', 'build.gradle');
    if (!fs.existsSync(appGradlePath)) {
      errors.push(`Android app build.gradle not found at "${appGradlePath}"`);
    } else {
      const appGradle = fs.readFileSync(appGradlePath, 'utf8');
      const pluginPattern = new RegExp(
        `apply\\s+plugin:\\s*['"]${ANDROID_GOOGLE_SERVICES_PLUGIN.replace(/\./g, '\\.')}['"]`,
      );
      if (!pluginPattern.test(appGradle)) {
        errors.push(
          `Android app build.gradle must apply '${ANDROID_GOOGLE_SERVICES_PLUGIN}' when OUTPOST_REQUIRE_GOOGLE_SERVICES=1`,
        );
      }
    }
  }

  return errors;
}

function getEnabledIosExtensions(identity) {
  const result = [];
  for (const key of IOS_EXTENSION_KEYS) {
    const target = identity.ios.targets?.[key];
    if (target && target.enabled && !target.testOnly) {
      result.push({
        key,
        target,
        rule: IOS_EXTENSION_RULES[key],
      });
    }
  }
  return result;
}

export function validatePrebuiltIosPlistAndEntitlements({
  mainInfoPlistXml,
  mainEntitlementsXml,
  expoPlistXml,
  nseInfoPlistXml,
  nseEntitlementsXml,
  extensions,
  identity,
  requireTeamId = false,
  expectNotificationFiltering,
  expectMailClient,
  pbxprojContents,
  dogfoodOtaEnabled = false,
  allowTestOtaConfig = false,
  expectedUpdatesUrl = DEFAULT_DOGFOOD_UPDATES_URL,
  expectedCertificatePem,
  expectedGitSha,
  expectedRuntimeVersion,
  resolvedFingerprintFromFile,
  mobileRoot = DEFAULT_MOBILE_ROOT,
}) {
  const errors = [];
  const variant = identity.variant;
  const enabledExtensions = getEnabledIosExtensions(identity);
  const effectiveExpectFiltering =
    expectNotificationFiltering ?? Boolean(identity.entitlements?.iosNotificationFiltering);
  const effectiveExpectMailClient =
    expectMailClient ?? Boolean(identity.entitlements?.iosMailClient);

  const extensionXmlMap = {
    ...(nseInfoPlistXml !== undefined || nseEntitlementsXml !== undefined
      ? {
          notificationServiceExtension: {
            infoPlistXml: nseInfoPlistXml,
            entitlementsXml: nseEntitlementsXml,
          },
        }
      : {}),
    ...(extensions ?? {}),
  };

  if (requireTeamId) {
    if (!identity.iosTeamId || !APPLE_TEAM_ID_PATTERN.test(identity.iosTeamId)) {
      errors.push(
        'Apple Team ID is required when OUTPOST_REQUIRE_TEAM_ID=1 (set publisher.iosTeamId in mobile/identity.manifest.json or APPLE_TEAM_ID)',
      );
    } else if (typeof pbxprojContents === 'string') {
      const escapedTeamId = identity.iosTeamId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const teamPattern = new RegExp(`DEVELOPMENT_TEAM\\s*=\\s*"?${escapedTeamId}"?\\s*;`);
      const buildSettingsBlocks = [
        ...pbxprojContents.matchAll(/buildSettings\s*=\s*\{([\s\S]*?)\};/g),
      ].map((m) => m[1]);

      if (buildSettingsBlocks.length > 0) {
        const expectedBundleIds = [
          { label: 'main app', bundleId: identity.ios.bundleIdentifier },
          ...enabledExtensions.map(({ target, rule }) => ({
            label: rule.label,
            bundleId: target.bundleIdentifier,
          })),
        ];
        for (const { label, bundleId } of expectedBundleIds) {
          const escapedBundleId = bundleId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const bundlePattern = new RegExp(
            `PRODUCT_BUNDLE_IDENTIFIER\\s*=\\s*"?${escapedBundleId}"?\\s*;`,
          );
          const matchingBlocks = buildSettingsBlocks.filter((block) => bundlePattern.test(block));
          if (matchingBlocks.length === 0) {
            errors.push(
              `${variant} Xcode project.pbxproj is missing buildSettings for ${label} target (${bundleId})`,
            );
          } else if (matchingBlocks.some((block) => !teamPattern.test(block))) {
            errors.push(
              `${variant} Xcode project.pbxproj ${label} target (${bundleId}) is missing DEVELOPMENT_TEAM = ${identity.iosTeamId}`,
            );
          }
        }
      } else if (!teamPattern.test(pbxprojContents)) {
        errors.push(
          `${variant} Xcode project.pbxproj is missing DEVELOPMENT_TEAM = ${identity.iosTeamId}`,
        );
      }
    }
  }

  let mainInfo;
  let mainEntitlements;
  try {
    mainInfo = parsePlistXml(mainInfoPlistXml);
  } catch (error) {
    errors.push(
      `${variant} iOS main Info.plist parse error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    mainEntitlements = parsePlistXml(mainEntitlementsXml);
  } catch (error) {
    errors.push(
      `${variant} iOS main entitlements parse error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const parsedExtensions = [];
  for (const ext of enabledExtensions) {
    const extXml = extensionXmlMap[ext.key];
    if (!extXml || !extXml.infoPlistXml || !extXml.entitlementsXml) {
      errors.push(
        `${variant} iOS ${ext.rule.label} (${ext.target.name}) Info.plist and entitlements are required`,
      );
      continue;
    }
    let extInfo;
    let extEntitlements;
    try {
      extInfo = parsePlistXml(extXml.infoPlistXml);
    } catch (error) {
      errors.push(
        `${variant} iOS ${ext.rule.label} Info.plist parse error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      extEntitlements = parsePlistXml(extXml.entitlementsXml);
    } catch (error) {
      errors.push(
        `${variant} iOS ${ext.rule.label} entitlements parse error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (extInfo && extEntitlements) {
      parsedExtensions.push({ ...ext, info: extInfo, entitlements: extEntitlements });
    }
  }

  if (errors.length > 0 && (!mainInfo || !mainEntitlements)) {
    return errors;
  }

  // Main app Info.plist
  if (mainInfo && typeof mainInfo === 'object') {
    const bgModes = Array.isArray(mainInfo.UIBackgroundModes) ? mainInfo.UIBackgroundModes : [];
    const allowedModes = new Set(IOS_ALLOWED_BACKGROUND_MODES);
    for (const requiredMode of IOS_ALLOWED_BACKGROUND_MODES) {
      if (!bgModes.includes(requiredMode)) {
        errors.push(`${variant} iOS Info.plist UIBackgroundModes must include "${requiredMode}"`);
      }
    }
    for (const mode of bgModes) {
      if (!allowedModes.has(mode)) {
        errors.push(
          `${variant} iOS Info.plist declares unexpected UIBackgroundModes entry "${String(mode)}"`,
        );
      }
    }

    const bgTaskIds = Array.isArray(mainInfo.BGTaskSchedulerPermittedIdentifiers)
      ? mainInfo.BGTaskSchedulerPermittedIdentifiers
      : [];
    for (const requiredId of IOS_BACKGROUND_TASK_IDENTIFIERS) {
      if (!bgTaskIds.includes(requiredId)) {
        errors.push(
          `${variant} iOS Info.plist BGTaskSchedulerPermittedIdentifiers must include "${requiredId}"`,
        );
      }
    }
    if (bgTaskIds.includes('com.expo.modules.backgroundtask.processing')) {
      errors.push(
        `${variant} iOS Info.plist BGTaskSchedulerPermittedIdentifiers must not include legacy "com.expo.modules.backgroundtask.processing"`,
      );
    }

    const faceIdUsage = mainInfo.NSFaceIDUsageDescription;
    if (typeof faceIdUsage !== 'string' || faceIdUsage.trim() === '') {
      errors.push(
        `${variant} iOS main Info.plist must set a non-empty NSFaceIDUsageDescription for App Lock`,
      );
    } else if (!/app lock/i.test(faceIdUsage)) {
      errors.push(`${variant} iOS main Info.plist NSFaceIDUsageDescription must explain App Lock`);
    }

    if (mainInfo.ITSAppUsesNonExemptEncryption !== false) {
      errors.push(`${variant} iOS main Info.plist must set ITSAppUsesNonExemptEncryption = false`);
    }

    if (mainInfo.OutpostAppGroup !== identity.ios.appGroup) {
      errors.push(
        `${variant} iOS main Info.plist OutpostAppGroup ("${String(mainInfo.OutpostAppGroup)}") !== expected "${identity.ios.appGroup}"`,
      );
    }
    if (mainInfo.OutpostKeychainAccessGroup !== identity.ios.keychainAccessGroup) {
      errors.push(
        `${variant} iOS main Info.plist OutpostKeychainAccessGroup ("${String(mainInfo.OutpostKeychainAccessGroup)}") !== expected "${identity.ios.keychainAccessGroup}"`,
      );
    }
    if (mainInfo.OutpostOAuthClientId !== identity.oauth.clientId) {
      errors.push(
        `${variant} iOS main Info.plist OutpostOAuthClientId ("${String(mainInfo.OutpostOAuthClientId)}") !== expected "${identity.oauth.clientId}"`,
      );
    }
    if (mainInfo.OutpostOAuthRedirectUri !== identity.oauth.redirectUri) {
      errors.push(
        `${variant} iOS main Info.plist OutpostOAuthRedirectUri ("${String(mainInfo.OutpostOAuthRedirectUri)}") !== expected "${identity.oauth.redirectUri}"`,
      );
    }
    const urlTypes = Array.isArray(mainInfo.CFBundleURLTypes) ? mainInfo.CFBundleURLTypes : [];
    const hasOAuthScheme = urlTypes.some(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        Array.isArray(entry.CFBundleURLSchemes) &&
        entry.CFBundleURLSchemes.includes(identity.oauth.scheme),
    );
    if (!hasOAuthScheme) {
      errors.push(
        `${variant} iOS main Info.plist CFBundleURLTypes is missing OAuth scheme "${identity.oauth.scheme}"`,
      );
    }
    const hasMailtoScheme = urlTypes.some(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        Array.isArray(entry.CFBundleURLSchemes) &&
        entry.CFBundleURLSchemes.includes('mailto'),
    );
    if (effectiveExpectMailClient && !hasMailtoScheme) {
      errors.push(
        `${variant} iOS main Info.plist CFBundleURLTypes must include "mailto" scheme when iosMailClient is enabled`,
      );
    } else if (!effectiveExpectMailClient && hasMailtoScheme) {
      errors.push(
        `${variant} iOS main Info.plist CFBundleURLTypes must not include "mailto" scheme when iosMailClient is disabled`,
      );
    }
    if (effectiveExpectMailClient && mainInfo.OutpostMailClientEnabled !== true) {
      errors.push(
        `${variant} iOS main Info.plist must set OutpostMailClientEnabled = true when iosMailClient is enabled`,
      );
    }
    if (
      variant === 'production' &&
      mainInfo.NSAppTransportSecurity?.NSAllowsArbitraryLoads !== false
    ) {
      errors.push(
        'production iOS main Info.plist must set NSAppTransportSecurity.NSAllowsArbitraryLoads = false',
      );
    }
    if (mainInfo.LSSupportsOpeningDocumentsInPlace === true) {
      errors.push(
        `${variant} iOS main Info.plist must keep LSSupportsOpeningDocumentsInPlace = false`,
      );
    }

    const expectedChannel = expectedBuildChannel(variant, dogfoodOtaEnabled);
    if (mainInfo[IOS_BUILD_CHANNEL_PLIST_KEY] !== expectedChannel) {
      errors.push(
        `${variant} iOS main Info.plist ${IOS_BUILD_CHANNEL_PLIST_KEY} ("${String(mainInfo[IOS_BUILD_CHANNEL_PLIST_KEY])}") !== expected "${expectedChannel}"`,
      );
    }
    errors.push(
      ...validateNativeGitShaValue(
        mainInfo[IOS_NATIVE_GIT_SHA_PLIST_KEY],
        `${variant} iOS main Info.plist ${IOS_NATIVE_GIT_SHA_PLIST_KEY}`,
        { dogfoodOtaEnabled, expectedGitSha },
      ),
    );
    const docTypes = Array.isArray(mainInfo.CFBundleDocumentTypes)
      ? mainInfo.CFBundleDocumentTypes
      : [];
    for (const reqDocType of IOS_IMPORT_DOCUMENT_TYPES) {
      for (const uti of reqDocType.LSItemContentTypes) {
        const matched = docTypes.find(
          (entry) =>
            entry &&
            typeof entry === 'object' &&
            Array.isArray(entry.LSItemContentTypes) &&
            entry.LSItemContentTypes.includes(uti),
        );
        if (!matched) {
          errors.push(
            `${variant} iOS main Info.plist CFBundleDocumentTypes is missing UTI "${uti}"`,
          );
        } else if (matched.LSHandlerRank !== reqDocType.LSHandlerRank) {
          errors.push(
            `${variant} iOS main Info.plist CFBundleDocumentTypes entry for "${uti}" must set LSHandlerRank = "${reqDocType.LSHandlerRank}", got "${String(matched.LSHandlerRank)}"`,
          );
        }
      }
    }
  }

  // Main app entitlements
  let mainAppGroups = [];
  let mainKeychainGroups = [];
  if (mainEntitlements && typeof mainEntitlements === 'object') {
    mainAppGroups = sortedUniqueStrings(mainEntitlements['com.apple.security.application-groups']);
    mainKeychainGroups = sortedUniqueStrings(mainEntitlements['keychain-access-groups']);

    if (!mainAppGroups.includes(identity.ios.appGroup)) {
      errors.push(
        `${variant} iOS main entitlements missing expected App Group "${identity.ios.appGroup}"`,
      );
    }
    if (!mainKeychainGroups.includes(identity.ios.keychainAccessGroup)) {
      errors.push(
        `${variant} iOS main entitlements missing expected Keychain Access Group "${identity.ios.keychainAccessGroup}"`,
      );
    }
    if (
      mainEntitlements['aps-environment'] !== 'development' &&
      mainEntitlements['aps-environment'] !== 'production'
    ) {
      errors.push(
        `${variant} iOS main entitlements must set aps-environment to "development" or "production", got "${String(mainEntitlements['aps-environment'])}"`,
      );
    }

    const hasMailClientEntitlement = mainEntitlements[IOS_MAIL_CLIENT_ENTITLEMENT] === true;
    const hasAnyMailClientKey = Object.prototype.hasOwnProperty.call(
      mainEntitlements,
      IOS_MAIL_CLIENT_ENTITLEMENT,
    );
    if (effectiveExpectMailClient && !hasMailClientEntitlement) {
      errors.push(
        `${variant} iOS main entitlements must set ${IOS_MAIL_CLIENT_ENTITLEMENT} = true when iosMailClient is enabled`,
      );
    } else if (!effectiveExpectMailClient && hasAnyMailClientKey) {
      errors.push(
        `${variant} iOS main entitlements must not include ${IOS_MAIL_CLIENT_ENTITLEMENT} unless iosMailClient is enabled`,
      );
    }
  }

  // Every enabled iOS extension Info.plist + entitlements parity
  for (const {
    key,
    target,
    rule,
    info: extInfo,
    entitlements: extEntitlements,
  } of parsedExtensions) {
    if (extInfo && typeof extInfo === 'object') {
      if (
        extInfo.CFBundleIdentifier !== target.bundleIdentifier &&
        extInfo.CFBundleIdentifier !== '$(PRODUCT_BUNDLE_IDENTIFIER)'
      ) {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist CFBundleIdentifier ("${String(extInfo.CFBundleIdentifier)}") !== expected "${target.bundleIdentifier}"`,
        );
      }
      if (extInfo.CFBundlePackageType !== 'XPC!') {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist CFBundlePackageType must be "XPC!", got "${String(extInfo.CFBundlePackageType)}"`,
        );
      }
      if (extInfo.CFBundleShortVersionString !== '$(MARKETING_VERSION)') {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist CFBundleShortVersionString must be "$(MARKETING_VERSION)", got "${String(extInfo.CFBundleShortVersionString)}"`,
        );
      }
      if (extInfo.CFBundleVersion !== '$(CURRENT_PROJECT_VERSION)') {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist CFBundleVersion must be "$(CURRENT_PROJECT_VERSION)", got "${String(extInfo.CFBundleVersion)}"`,
        );
      }
      if (extInfo.NSExtension?.NSExtensionPointIdentifier !== rule.extensionPointIdentifier) {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist NSExtensionPointIdentifier must be "${rule.extensionPointIdentifier}"`,
        );
      }
      if (extInfo.NSExtension?.NSExtensionPrincipalClass !== rule.principalClass) {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist NSExtensionPrincipalClass must be "${rule.principalClass}"`,
        );
      }
      if (extInfo.OutpostAppGroup !== identity.ios.appGroup) {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist OutpostAppGroup ("${String(extInfo.OutpostAppGroup)}") !== expected "${identity.ios.appGroup}"`,
        );
      }
      if (extInfo.OutpostKeychainAccessGroup !== identity.ios.keychainAccessGroup) {
        errors.push(
          `${variant} iOS ${rule.label} Info.plist OutpostKeychainAccessGroup ("${String(extInfo.OutpostKeychainAccessGroup)}") !== expected "${identity.ios.keychainAccessGroup}"`,
        );
      }
      if (
        variant === 'production' &&
        extInfo.NSAppTransportSecurity?.NSAllowsArbitraryLoads !== false
      ) {
        errors.push(
          `production iOS ${rule.label} Info.plist must set NSAppTransportSecurity.NSAllowsArbitraryLoads = false`,
        );
      }

      if (key === 'notificationServiceExtension') {
        if (effectiveExpectFiltering && extInfo.OutpostNotificationFilteringEnabled !== true) {
          errors.push(
            `${variant} iOS NSE Info.plist must set OutpostNotificationFilteringEnabled = true when iosNotificationFiltering is enabled`,
          );
        }
      } else if (key === 'shareExtension') {
        const activationRule =
          extInfo.NSExtension?.NSExtensionAttributes?.NSExtensionActivationRule;
        if (activationRule === undefined) {
          errors.push(
            `${variant} iOS Share Extension Info.plist must declare NSExtensionAttributes.NSExtensionActivationRule`,
          );
        } else if (typeof activationRule === 'string' && activationRule.includes('TRUEPREDICATE')) {
          errors.push(
            `${variant} iOS Share Extension Info.plist must not use TRUEPREDICATE in NSExtensionActivationRule`,
          );
        }
        if (extInfo.OutpostOAuthScheme !== identity.oauth.scheme) {
          errors.push(
            `${variant} iOS Share Extension Info.plist OutpostOAuthScheme ("${String(extInfo.OutpostOAuthScheme)}") !== expected "${identity.oauth.scheme}"`,
          );
        }
        if (
          typeof extInfo.NSFaceIDUsageDescription !== 'string' ||
          extInfo.NSFaceIDUsageDescription.trim() === ''
        ) {
          errors.push(
            `${variant} iOS Share Extension Info.plist must set a non-empty NSFaceIDUsageDescription`,
          );
        }
      } else if (key === 'fileProviderExtension') {
        if (extInfo.NSExtension?.NSExtensionFileProviderSupportsEnumeration !== true) {
          errors.push(
            `${variant} iOS File Provider Info.plist must set NSExtensionFileProviderSupportsEnumeration = true`,
          );
        }
        if (extInfo.NSExtension?.NSExtensionFileProviderDocumentGroup !== identity.ios.appGroup) {
          errors.push(
            `${variant} iOS File Provider Info.plist NSExtensionFileProviderDocumentGroup ("${String(extInfo.NSExtension?.NSExtensionFileProviderDocumentGroup)}") !== expected "${identity.ios.appGroup}"`,
          );
        }
      }
    }

    if (extEntitlements && typeof extEntitlements === 'object' && mainEntitlements) {
      const extAppGroups = sortedUniqueStrings(
        extEntitlements['com.apple.security.application-groups'],
      );
      const extKeychainGroups = sortedUniqueStrings(extEntitlements['keychain-access-groups']);

      if (!extAppGroups.includes(identity.ios.appGroup)) {
        errors.push(
          `${variant} iOS ${rule.label} entitlements missing expected App Group "${identity.ios.appGroup}"`,
        );
      }
      if (!arraysEqual(mainAppGroups, extAppGroups)) {
        errors.push(
          `${variant} iOS main app and ${rule.label} App Group parity mismatch: main=${JSON.stringify(mainAppGroups)}, ext=${JSON.stringify(extAppGroups)}`,
        );
      }

      if (!extKeychainGroups.includes(identity.ios.keychainAccessGroup)) {
        errors.push(
          `${variant} iOS ${rule.label} entitlements missing expected Keychain Access Group "${identity.ios.keychainAccessGroup}"`,
        );
      }
      if (!arraysEqual(mainKeychainGroups, extKeychainGroups)) {
        errors.push(
          `${variant} iOS main app and ${rule.label} Keychain Access Group parity mismatch: main=${JSON.stringify(mainKeychainGroups)}, ext=${JSON.stringify(extKeychainGroups)}`,
        );
      }

      if (key === 'notificationServiceExtension') {
        const hasFilteringEntitlement =
          extEntitlements[IOS_NOTIFICATION_FILTERING_ENTITLEMENT] === true;
        const hasAnyFilteringKey = Object.prototype.hasOwnProperty.call(
          extEntitlements,
          IOS_NOTIFICATION_FILTERING_ENTITLEMENT,
        );
        if (effectiveExpectFiltering && !hasFilteringEntitlement) {
          errors.push(
            `${variant} iOS NSE entitlements must set ${IOS_NOTIFICATION_FILTERING_ENTITLEMENT} = true when iosNotificationFiltering is enabled`,
          );
        } else if (!effectiveExpectFiltering && hasAnyFilteringKey) {
          errors.push(
            `${variant} iOS NSE entitlements must not include ${IOS_NOTIFICATION_FILTERING_ENTITLEMENT} unless iosNotificationFiltering is enabled`,
          );
        }
      }
    }
  }

  if (typeof expoPlistXml === 'string') {
    errors.push(
      ...validateIosExpoPlistXml(expoPlistXml, {
        variant,
        dogfoodOtaEnabled,
        allowTestOtaConfig,
        expectedUpdatesUrl,
        expectedCertificatePem,
        expectedRuntimeVersion,
        resolvedFingerprintFromFile,
        isArchive: false,
        mobileRoot,
      }),
    );
  }

  return errors;
}

export function validatePrebuiltIosDir({
  iosDir,
  identity,
  requireTeamId = false,
  expectNotificationFiltering,
  expectMailClient,
  dogfoodOtaEnabled = false,
  allowTestOtaConfig = false,
  expectedUpdatesUrl = DEFAULT_DOGFOOD_UPDATES_URL,
  expectedCertificatePem,
  expectedGitSha,
  expectedRuntimeVersion,
  fingerprintFilePath,
  mobileRoot = DEFAULT_MOBILE_ROOT,
}) {
  const errors = [];
  const projectName = identity.displayName.replace(/\s+/g, '');
  const enabledExtensions = getEnabledIosExtensions(identity);
  if (!enabledExtensions.some((ext) => ext.key === 'notificationServiceExtension')) {
    return [
      `${identity.variant} identity manifest is missing enabled notificationServiceExtension`,
    ];
  }
  if (!enabledExtensions.some((ext) => ext.key === 'shareExtension')) {
    return [`${identity.variant} identity manifest is missing enabled shareExtension`];
  }
  if (!enabledExtensions.some((ext) => ext.key === 'fileProviderExtension')) {
    return [`${identity.variant} identity manifest is missing enabled fileProviderExtension`];
  }

  if (identity.variant === 'production') {
    const forbiddenHelperDir = path.join(iosDir, 'OutpostAuthRefreshHelper');
    if (fs.existsSync(forbiddenHelperDir)) {
      errors.push(
        `production iOS prebuild must not include test-only OutpostAuthRefreshHelper directory ("${forbiddenHelperDir}")`,
      );
    }
  }

  const mainInfoPath = path.join(iosDir, projectName, 'Info.plist');
  const mainEntPath = path.join(iosDir, projectName, `${projectName}.entitlements`);
  const supportingExpoPlistPath = path.join(iosDir, projectName, 'Supporting', 'Expo.plist');
  const directExpoPlistPath = path.join(iosDir, projectName, 'Expo.plist');
  const expoPlistPath = fs.existsSync(supportingExpoPlistPath)
    ? supportingExpoPlistPath
    : directExpoPlistPath;
  const pbxprojPath = path.join(iosDir, `${projectName}.xcodeproj`, 'project.pbxproj');

  const requiredFiles = [
    ['main Info.plist', mainInfoPath],
    ['main entitlements', mainEntPath],
    ['Expo.plist', expoPlistPath],
  ];
  const extPaths = {};
  for (const { key, target, rule } of enabledExtensions) {
    const infoPath = path.join(iosDir, target.name, 'Info.plist');
    const entPath = path.join(iosDir, target.name, `${target.name}.entitlements`);
    extPaths[key] = { infoPath, entPath };
    requiredFiles.push(
      [`${rule.label} (${target.name}) Info.plist`, infoPath],
      [`${rule.label} (${target.name}) entitlements`, entPath],
    );
  }
  if (requireTeamId) {
    requiredFiles.push(['Xcode project.pbxproj', pbxprojPath]);
  }

  for (const [label, filePath] of requiredFiles) {
    if (!fs.existsSync(filePath)) {
      errors.push(`Prebuilt iOS ${label} not found at "${filePath}"`);
    }
  }

  let resolvedFingerprintFromFile;
  if (fingerprintFilePath) {
    if (!fs.existsSync(fingerprintFilePath)) {
      errors.push(`iOS fingerprint file not found at "${fingerprintFilePath}"`);
    } else {
      resolvedFingerprintFromFile = fs.readFileSync(fingerprintFilePath, 'utf8');
    }
  }

  if (errors.length > 0) {
    return errors;
  }

  const pbxprojContents = fs.existsSync(pbxprojPath)
    ? fs.readFileSync(pbxprojPath, 'utf8')
    : undefined;

  const extensions = {};
  for (const [key, { infoPath, entPath }] of Object.entries(extPaths)) {
    extensions[key] = {
      infoPlistXml: fs.readFileSync(infoPath, 'utf8'),
      entitlementsXml: fs.readFileSync(entPath, 'utf8'),
    };
  }

  errors.push(
    ...validatePrebuiltIosPlistAndEntitlements({
      mainInfoPlistXml: fs.readFileSync(mainInfoPath, 'utf8'),
      mainEntitlementsXml: fs.readFileSync(mainEntPath, 'utf8'),
      expoPlistXml: fs.readFileSync(expoPlistPath, 'utf8'),
      extensions,
      identity,
      requireTeamId,
      expectNotificationFiltering,
      expectMailClient,
      pbxprojContents,
      dogfoodOtaEnabled,
      allowTestOtaConfig,
      expectedUpdatesUrl,
      expectedCertificatePem,
      expectedGitSha,
      expectedRuntimeVersion,
      resolvedFingerprintFromFile,
      mobileRoot,
    }),
  );

  return errors;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates an embedded Expo `app.config` JSON payload packaged into an iOS
 * `.xcarchive` (`EXConstants.bundle/app.config`) or Android `.aab`
 * (`base/assets/app.config`) against the expected resolved identity and
 * host binary metadata.
 */
export function validateEmbeddedAppConfig(
  rawOrParsed,
  {
    identity,
    platform = 'all',
    hostAppId,
    hostIdentityVariant,
    dogfoodOtaEnabled = false,
    allowTestOtaConfig = false,
    expectedUpdatesUrl = DEFAULT_DOGFOOD_UPDATES_URL,
    expectedGitSha,
  } = {},
) {
  const errors = [];
  if (!identity) {
    return ['embedded app.config validation requires a resolved identity'];
  }
  const expectedVariant = identity.variant;
  const label = `${expectedVariant} ${platform} embedded app.config`;

  let parsed = rawOrParsed;
  if (typeof rawOrParsed === 'string') {
    if (rawOrParsed.trim().length === 0) {
      return [`${label} is empty`];
    }
    try {
      parsed = JSON.parse(rawOrParsed);
    } catch (error) {
      return [
        `${label} JSON parse error: ${error instanceof Error ? error.message : String(error)}`,
      ];
    }
  }

  if (!isPlainObject(parsed)) {
    return [`${label} must contain a JSON object`];
  }

  const extra = isPlainObject(parsed.extra) ? parsed.extra : null;
  const embedded = extra && isPlainObject(extra.outpostIdentity) ? extra.outpostIdentity : null;
  if (!embedded) {
    return [`${label} is missing extra.outpostIdentity object`];
  }

  if (embedded.variant !== identity.variant) {
    errors.push(
      `${label} extra.outpostIdentity.variant ("${String(embedded.variant)}") !== expected "${identity.variant}"`,
    );
  }

  const embeddedIosBundleId = isPlainObject(embedded.ios)
    ? embedded.ios.bundleIdentifier
    : undefined;
  if (embeddedIosBundleId !== identity.ios.bundleIdentifier) {
    errors.push(
      `${label} extra.outpostIdentity.ios.bundleIdentifier ("${String(embeddedIosBundleId)}") !== expected "${identity.ios.bundleIdentifier}"`,
    );
  }

  const embeddedIosAppGroup = isPlainObject(embedded.ios) ? embedded.ios.appGroup : undefined;
  if (embeddedIosAppGroup !== identity.ios.appGroup) {
    errors.push(
      `${label} extra.outpostIdentity.ios.appGroup ("${String(embeddedIosAppGroup)}") !== expected "${identity.ios.appGroup}"`,
    );
  }

  const embeddedAndroidAppId = isPlainObject(embedded.android)
    ? embedded.android.applicationId
    : undefined;
  if (embeddedAndroidAppId !== identity.android.applicationId) {
    errors.push(
      `${label} extra.outpostIdentity.android.applicationId ("${String(embeddedAndroidAppId)}") !== expected "${identity.android.applicationId}"`,
    );
  }

  const embeddedOAuthScheme = isPlainObject(embedded.oauth) ? embedded.oauth.scheme : undefined;
  if (embeddedOAuthScheme !== identity.oauth.scheme) {
    errors.push(
      `${label} extra.outpostIdentity.oauth.scheme ("${String(embeddedOAuthScheme)}") !== expected "${identity.oauth.scheme}"`,
    );
  }

  const embeddedOAuthRedirectUri = isPlainObject(embedded.oauth)
    ? embedded.oauth.redirectUri
    : undefined;
  if (embeddedOAuthRedirectUri !== identity.oauth.redirectUri) {
    errors.push(
      `${label} extra.outpostIdentity.oauth.redirectUri ("${String(embeddedOAuthRedirectUri)}") !== expected "${identity.oauth.redirectUri}"`,
    );
  }

  // Also verify top-level Expo config fields mirror the resolved identity.
  if (parsed.scheme !== identity.oauth.scheme) {
    errors.push(
      `${label} top-level scheme ("${String(parsed.scheme)}") !== expected "${identity.oauth.scheme}"`,
    );
  }
  const topIosBundleId = isPlainObject(parsed.ios) ? parsed.ios.bundleIdentifier : undefined;
  if (topIosBundleId !== identity.ios.bundleIdentifier) {
    errors.push(
      `${label} top-level ios.bundleIdentifier ("${String(topIosBundleId)}") !== expected "${identity.ios.bundleIdentifier}"`,
    );
  }
  const topAndroidPackage = isPlainObject(parsed.android) ? parsed.android.package : undefined;
  if (topAndroidPackage !== identity.android.applicationId) {
    errors.push(
      `${label} top-level android.package ("${String(topAndroidPackage)}") !== expected "${identity.android.applicationId}"`,
    );
  }

  if (hostAppId !== undefined) {
    const trimmedHostAppId = typeof hostAppId === 'string' ? hostAppId.trim() : '';
    if (!trimmedHostAppId) {
      errors.push(`${label} host native app identifier is empty`);
    } else if (platform === 'ios') {
      if (trimmedHostAppId !== identity.ios.bundleIdentifier) {
        errors.push(
          `${label} host iOS CFBundleIdentifier ("${trimmedHostAppId}") !== expected "${identity.ios.bundleIdentifier}"`,
        );
      }
      if (trimmedHostAppId !== embeddedIosBundleId) {
        errors.push(
          `${label} host iOS CFBundleIdentifier ("${trimmedHostAppId}") !== embedded ios.bundleIdentifier ("${String(embeddedIosBundleId)}")`,
        );
      }
    } else if (platform === 'android') {
      if (trimmedHostAppId !== identity.android.applicationId) {
        errors.push(
          `${label} host Android applicationId ("${trimmedHostAppId}") !== expected "${identity.android.applicationId}"`,
        );
      }
      if (trimmedHostAppId !== embeddedAndroidAppId) {
        errors.push(
          `${label} host Android applicationId ("${trimmedHostAppId}") !== embedded android.applicationId ("${String(embeddedAndroidAppId)}")`,
        );
      }
    } else {
      if (
        trimmedHostAppId !== identity.ios.bundleIdentifier ||
        trimmedHostAppId !== identity.android.applicationId
      ) {
        errors.push(
          `${label} host native app identifier ("${trimmedHostAppId}") does not match expected iOS/Android identifiers`,
        );
      }
    }
  }

  if (hostIdentityVariant !== undefined) {
    const trimmedHostVariant =
      typeof hostIdentityVariant === 'string' ? hostIdentityVariant.trim() : '';
    if (trimmedHostVariant !== identity.variant) {
      errors.push(
        `${label} host OutpostIdentityVariant ("${trimmedHostVariant}") !== expected "${identity.variant}"`,
      );
    }
    if (trimmedHostVariant !== embedded.variant) {
      errors.push(
        `${label} host OutpostIdentityVariant ("${trimmedHostVariant}") !== embedded variant ("${String(embedded.variant)}")`,
      );
    }
  }

  // Archived public config provenance & OTA checks (accounting for Expo
  // stripping updates.codeSigningCertificate and updates.codeSigningMetadata
  // from archived public app.config).
  if (dogfoodOtaEnabled && identity.variant !== 'production') {
    errors.push(`${label} cannot enable dogfood OTA on variant "${identity.variant}"`);
  }

  const expectedChannel = expectedBuildChannel(identity.variant, dogfoodOtaEnabled);
  const outpostBuild = isPlainObject(extra.outpostBuild) ? extra.outpostBuild : null;
  if (!outpostBuild) {
    errors.push(`${label} is missing extra.outpostBuild object`);
  } else {
    if (outpostBuild.channel !== expectedChannel) {
      errors.push(
        `${label} extra.outpostBuild.channel ("${String(outpostBuild.channel)}") !== expected "${expectedChannel}"`,
      );
    }
    if (outpostBuild.dogfoodOtaEnabled !== dogfoodOtaEnabled) {
      errors.push(
        `${label} extra.outpostBuild.dogfoodOtaEnabled (${String(outpostBuild.dogfoodOtaEnabled)}) !== expected ${String(dogfoodOtaEnabled)}`,
      );
    }
    errors.push(
      ...validateNativeGitShaValue(outpostBuild.gitSha, `${label} extra.outpostBuild.gitSha`, {
        dogfoodOtaEnabled,
        expectedGitSha,
      }),
    );
  }

  const updates = isPlainObject(parsed.updates) ? parsed.updates : null;
  if (!dogfoodOtaEnabled) {
    if (!updates || updates.enabled !== false) {
      errors.push(
        `${label} must set updates.enabled = false when dogfood OTA is disabled (got ${JSON.stringify(updates?.enabled)})`,
      );
    }
    if (
      updates &&
      updates.checkAutomatically !== undefined &&
      updates.checkAutomatically !== 'NEVER'
    ) {
      errors.push(
        `${label} must set updates.checkAutomatically = "NEVER" when dogfood OTA is disabled (got ${JSON.stringify(updates.checkAutomatically)})`,
      );
    }
    if (updates && Object.prototype.hasOwnProperty.call(updates, 'url')) {
      errors.push(`${label} must not contain updates.url when dogfood OTA is disabled`);
    }
    if (updates && Object.prototype.hasOwnProperty.call(updates, 'codeSigningCertificate')) {
      errors.push(
        `${label} must not contain updates.codeSigningCertificate when dogfood OTA is disabled`,
      );
    }
    if (updates && Object.prototype.hasOwnProperty.call(updates, 'codeSigningMetadata')) {
      errors.push(
        `${label} must not contain updates.codeSigningMetadata when dogfood OTA is disabled`,
      );
    }
    if (Object.prototype.hasOwnProperty.call(parsed, 'runtimeVersion')) {
      errors.push(`${label} must not set runtimeVersion when dogfood OTA is disabled`);
    }
  } else {
    if (!updates || updates.enabled !== true) {
      errors.push(
        `${label} must set updates.enabled = true when dogfood OTA is enabled (got ${JSON.stringify(updates?.enabled)})`,
      );
    } else {
      errors.push(
        ...validateDogfoodUpdatesUrlValue(updates.url, `${label} updates.url`, {
          allowTestOtaConfig,
          expectedUpdatesUrl,
        }),
      );
      if (updates.checkAutomatically !== 'ON_ERROR_RECOVERY') {
        errors.push(
          `${label} must set updates.checkAutomatically = "ON_ERROR_RECOVERY" (got ${JSON.stringify(updates.checkAutomatically)})`,
        );
      }
      if (updates.fallbackToCacheTimeout !== 0) {
        errors.push(
          `${label} must set updates.fallbackToCacheTimeout = 0 (got ${JSON.stringify(updates.fallbackToCacheTimeout)})`,
        );
      }
    }
    const rv = parsed.runtimeVersion;
    const hasValidRuntimeVersion =
      (typeof rv === 'string' && rv.trim().length > 0) ||
      (isPlainObject(rv) && rv.policy === 'fingerprint');
    if (!hasValidRuntimeVersion) {
      errors.push(
        `${label} must set runtimeVersion (string or { policy: "fingerprint" }) when dogfood OTA is enabled`,
      );
    }
  }

  return errors;
}

export function validateEmbeddedAppConfigFile({
  embeddedConfigPath,
  identity,
  platform = 'all',
  hostAppId,
  hostIdentityVariant,
  dogfoodOtaEnabled = false,
  allowTestOtaConfig = false,
  expectedUpdatesUrl = DEFAULT_DOGFOOD_UPDATES_URL,
  expectedGitSha,
}) {
  if (!embeddedConfigPath || typeof embeddedConfigPath !== 'string') {
    return ['Embedded app.config path is required'];
  }
  if (!fs.existsSync(embeddedConfigPath)) {
    return [`Embedded app.config not found at "${embeddedConfigPath}"`];
  }
  let stat;
  try {
    stat = fs.statSync(embeddedConfigPath);
  } catch (error) {
    return [
      `Unable to stat embedded app.config at "${embeddedConfigPath}": ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
  if (!stat.isFile()) {
    return [`Embedded app.config path is not a regular file: "${embeddedConfigPath}"`];
  }
  let raw;
  try {
    raw = fs.readFileSync(embeddedConfigPath, 'utf8');
  } catch (error) {
    return [
      `Unable to read embedded app.config at "${embeddedConfigPath}": ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
  return validateEmbeddedAppConfig(raw, {
    identity,
    platform,
    hostAppId,
    hostIdentityVariant,
    dogfoodOtaEnabled,
    allowTestOtaConfig,
    expectedUpdatesUrl,
    expectedGitSha,
  });
}

function findFilesInBundle(rootDir, predicate) {
  const matches = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && predicate(fullPath, entry.name, dir)) {
        matches.push(fullPath);
      }
    }
  };
  walk(rootDir);
  return matches.sort();
}

function findIosEmbeddedAppConfigs(rootDir) {
  return findFilesInBundle(
    rootDir,
    (_fullPath, name, dir) => name === 'app.config' && path.basename(dir) === 'EXConstants.bundle',
  );
}

const BINARY_PLIST_MAGIC = 'bplist00';

/**
 * Reads an iOS `.plist` file as XML text. Real `xcodebuild` archives compile
 * `Info.plist` and `Expo.plist` to Apple binary plist (`bplist00`), so convert
 * binary plists transparently via `plutil -convert xml1 -o -`.
 */
function readPlistXmlFile(filePath) {
  const raw = fs.readFileSync(filePath);
  if (
    raw.length >= BINARY_PLIST_MAGIC.length &&
    raw.subarray(0, BINARY_PLIST_MAGIC.length).toString('ascii') === BINARY_PLIST_MAGIC
  ) {
    return execFileSync('plutil', ['-convert', 'xml1', '-o', '-', filePath], {
      encoding: 'utf8',
    });
  }
  return raw.toString('utf8');
}

function findIosExpoPlists(appBundlePath) {
  const candidates = [
    path.join(appBundlePath, 'Expo.plist'),
    path.join(appBundlePath, 'Supporting', 'Expo.plist'),
  ];
  return candidates.filter(
    (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
  );
}

function findIosUpdatesFingerprintFiles(appBundlePath) {
  return findFilesInBundle(
    appBundlePath,
    (_fullPath, name, dir) =>
      name === 'fingerprint' &&
      (path.basename(dir) === 'EXUpdates.bundle' ||
        path.basename(path.dirname(path.dirname(dir))) === 'EXUpdates.bundle'),
  );
}

export function extractIosArchivedRuntimeVersion({
  appBundlePath,
  expoPlistPath,
  fingerprintFilePath,
} = {}) {
  const errors = [];
  let resolvedExpoPlistPath = expoPlistPath;
  if (!resolvedExpoPlistPath && appBundlePath) {
    const plists = findIosExpoPlists(appBundlePath);
    if (plists.length === 0) {
      return {
        runtimeVersion: null,
        source: null,
        errors: [`Archived iOS .app bundle at "${appBundlePath}" is missing Expo.plist`],
      };
    }
    if (plists.length > 1) {
      return {
        runtimeVersion: null,
        source: null,
        errors: [
          `Archived iOS .app bundle at "${appBundlePath}" contains ambiguous Expo.plist files: ${plists.join(', ')}`,
        ],
      };
    }
    resolvedExpoPlistPath = plists[0];
  }
  if (!resolvedExpoPlistPath || !fs.existsSync(resolvedExpoPlistPath)) {
    return {
      runtimeVersion: null,
      source: null,
      errors: [`iOS Expo.plist not found at "${String(resolvedExpoPlistPath)}"`],
    };
  }

  let plist;
  try {
    plist = parsePlistXml(readPlistXmlFile(resolvedExpoPlistPath));
  } catch (error) {
    return {
      runtimeVersion: null,
      source: null,
      errors: [
        `iOS Expo.plist parse error: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }

  const rawRv = isPlainObject(plist) ? plist.EXUpdatesRuntimeVersion : undefined;
  if (typeof rawRv !== 'string' || rawRv.trim().length === 0) {
    return {
      runtimeVersion: null,
      source: null,
      errors: ['iOS Expo.plist is missing EXUpdatesRuntimeVersion'],
    };
  }
  const trimmedRv = rawRv.trim();
  if (trimmedRv !== FINGERPRINT_RUNTIME_VERSION_SENTINEL) {
    return { runtimeVersion: trimmedRv, source: 'plist', errors: [] };
  }

  let resolvedFpPath = fingerprintFilePath;
  if (!resolvedFpPath && appBundlePath) {
    const fpFiles = findIosUpdatesFingerprintFiles(appBundlePath);
    if (fpFiles.length === 0) {
      errors.push(
        `Archived iOS .app bundle at "${appBundlePath}" is missing EXUpdates.bundle/fingerprint required by EXUpdatesRuntimeVersion="${FINGERPRINT_RUNTIME_VERSION_SENTINEL}"`,
      );
      return { runtimeVersion: null, source: null, errors };
    }
    if (fpFiles.length > 1) {
      errors.push(
        `Archived iOS .app bundle at "${appBundlePath}" contains ambiguous EXUpdates.bundle/fingerprint files: ${fpFiles.join(', ')}`,
      );
      return { runtimeVersion: null, source: null, errors };
    }
    resolvedFpPath = fpFiles[0];
  }

  if (!resolvedFpPath || !fs.existsSync(resolvedFpPath)) {
    errors.push(`EXUpdates.bundle/fingerprint not found at "${String(resolvedFpPath)}"`);
    return { runtimeVersion: null, source: null, errors };
  }
  const fpContents = fs.readFileSync(resolvedFpPath, 'utf8').trim();
  if (!fpContents) {
    errors.push(`EXUpdates.bundle/fingerprint at "${resolvedFpPath}" is empty`);
    return { runtimeVersion: null, source: null, errors };
  }
  return { runtimeVersion: fpContents, source: 'fingerprint-file', errors: [] };
}

/**
 * Validates an archived iOS `.app` bundle's embedded `EXConstants.bundle/app.config`
 * layout (failing if missing or ambiguous), native `Expo.plist` code-signing &
 * OTA settings, `Info.plist` provenance keys, and archived `EXUpdatesRuntimeVersion`
 * fingerprint parity.
 */
export function validateIosArchivedAppBundle({
  appBundlePath,
  identity,
  hostAppId,
  hostIdentityVariant,
  dogfoodOtaEnabled = false,
  allowTestOtaConfig = false,
  expectedUpdatesUrl = DEFAULT_DOGFOOD_UPDATES_URL,
  expectedCertificatePem,
  expectedGitSha,
  expectedRuntimeVersion,
  mobileRoot = DEFAULT_MOBILE_ROOT,
}) {
  if (!appBundlePath || typeof appBundlePath !== 'string' || !fs.existsSync(appBundlePath)) {
    return [`Archived iOS .app bundle not found at "${String(appBundlePath)}"`];
  }
  const errors = [];
  errors.push(
    ...validateExpectedRuntimeVersionFormat(expectedRuntimeVersion, 'Archived iOS .app bundle'),
  );
  if (dogfoodOtaEnabled && expectedRuntimeVersion === undefined) {
    errors.push(
      'Dogfood archived iOS .app bundle verification requires expectedRuntimeVersion (--expected-runtime-version)',
    );
  }
  const matches = findIosEmbeddedAppConfigs(appBundlePath);
  if (matches.length === 0) {
    errors.push(
      `Archived iOS .app bundle at "${appBundlePath}" is missing EXConstants.bundle/app.config`,
    );
  } else if (matches.length > 1) {
    errors.push(
      `Archived iOS .app bundle at "${appBundlePath}" contains ambiguous EXConstants.bundle/app.config files (${matches.length}): ${matches.join(', ')}`,
    );
  } else {
    errors.push(
      ...validateEmbeddedAppConfigFile({
        embeddedConfigPath: matches[0],
        identity,
        platform: 'ios',
        hostAppId,
        hostIdentityVariant,
        dogfoodOtaEnabled,
        allowTestOtaConfig,
        expectedUpdatesUrl,
        expectedGitSha,
      }),
    );
  }

  // Native Info.plist provenance check
  const infoPlistPath = path.join(appBundlePath, 'Info.plist');
  if (!fs.existsSync(infoPlistPath)) {
    errors.push(`Archived iOS .app bundle at "${appBundlePath}" is missing Info.plist`);
  } else {
    try {
      const infoPlist = parsePlistXml(readPlistXmlFile(infoPlistPath));
      if (!isPlainObject(infoPlist)) {
        errors.push(`Archived iOS Info.plist at "${infoPlistPath}" root element must be a <dict>`);
      } else {
        const expectedChannel = expectedBuildChannel(identity.variant, dogfoodOtaEnabled);
        if (infoPlist[IOS_BUILD_CHANNEL_PLIST_KEY] !== expectedChannel) {
          errors.push(
            `Archived iOS Info.plist ${IOS_BUILD_CHANNEL_PLIST_KEY} ("${String(infoPlist[IOS_BUILD_CHANNEL_PLIST_KEY])}") !== expected "${expectedChannel}"`,
          );
        }
        errors.push(
          ...validateNativeGitShaValue(
            infoPlist[IOS_NATIVE_GIT_SHA_PLIST_KEY],
            `Archived iOS Info.plist ${IOS_NATIVE_GIT_SHA_PLIST_KEY}`,
            { dogfoodOtaEnabled, expectedGitSha },
          ),
        );
      }
    } catch (error) {
      errors.push(
        `Archived iOS Info.plist parse error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // Native Expo.plist & EXUpdates.bundle/fingerprint check
  const expoPlists = findIosExpoPlists(appBundlePath);
  const fpFiles = findIosUpdatesFingerprintFiles(appBundlePath);
  if (!dogfoodOtaEnabled && fpFiles.length > 0) {
    errors.push(
      `Non-dogfood archived iOS .app bundle must not contain EXUpdates.bundle/fingerprint (${fpFiles.join(', ')})`,
    );
  }

  if (expoPlists.length === 0) {
    errors.push(`Archived iOS .app bundle at "${appBundlePath}" is missing Expo.plist`);
  } else if (expoPlists.length > 1) {
    errors.push(
      `Archived iOS .app bundle at "${appBundlePath}" contains ambiguous Expo.plist files: ${expoPlists.join(', ')}`,
    );
  } else {
    let resolvedFingerprintFromFile;
    if (fpFiles.length === 1) {
      resolvedFingerprintFromFile = fs.readFileSync(fpFiles[0], 'utf8').trim();
    } else if (fpFiles.length > 1) {
      errors.push(
        `Archived iOS .app bundle at "${appBundlePath}" contains ambiguous EXUpdates.bundle/fingerprint files: ${fpFiles.join(', ')}`,
      );
    }
    errors.push(
      ...validateIosExpoPlistXml(readPlistXmlFile(expoPlists[0]), {
        variant: identity.variant,
        dogfoodOtaEnabled,
        allowTestOtaConfig,
        expectedUpdatesUrl,
        expectedCertificatePem,
        expectedRuntimeVersion,
        resolvedFingerprintFromFile,
        isArchive: true,
        mobileRoot,
      }),
    );
  }

  return errors;
}

/**
 * Validates Android `.aab` ZIP entry names for embedded `base/assets/app.config`
 * (and `base/assets/fingerprint` for dogfood OTA builds), optionally validates
 * the extracted `app.config` and `fingerprint` files against expected runtime
 * fingerprint parity.
 */
export function validateAndroidAabEmbeddedConfigEntries({
  entries,
  embeddedConfigPath,
  fingerprintFilePath,
  identity,
  hostAppId,
  dogfoodOtaEnabled = false,
  allowTestOtaConfig = false,
  expectedUpdatesUrl = DEFAULT_DOGFOOD_UPDATES_URL,
  expectedGitSha,
  expectedRuntimeVersion,
}) {
  const errors = [];
  errors.push(
    ...validateExpectedRuntimeVersionFormat(expectedRuntimeVersion, 'Android .aab archive'),
  );
  if (dogfoodOtaEnabled && expectedRuntimeVersion === undefined) {
    errors.push(
      'Dogfood Android .aab archive verification requires expectedRuntimeVersion (--expected-runtime-version)',
    );
  }
  const entryList = Array.isArray(entries) ? entries : [];
  const matching = entryList
    .filter((entry) => typeof entry === 'string' && /(^|\/)assets\/app\.config$/.test(entry))
    .sort();
  if (matching.length === 0) {
    errors.push('Android .aab archive is missing base/assets/app.config');
  } else if (matching.length > 1 || matching[0] !== 'base/assets/app.config') {
    errors.push(
      `Android .aab archive has ambiguous or unexpected embedded app.config entries (${matching.length}): ${matching.join(', ')}`,
    );
  }

  const fpEntries = entryList
    .filter((entry) => typeof entry === 'string' && /(^|\/)assets\/fingerprint$/.test(entry))
    .sort();
  if (!dogfoodOtaEnabled) {
    if (fpEntries.length > 0) {
      errors.push(
        `Non-dogfood Android .aab archive must not contain assets/fingerprint (${fpEntries.join(', ')})`,
      );
    }
  } else if (fpEntries.length === 0) {
    errors.push('Dogfood Android .aab archive is missing base/assets/fingerprint');
  } else if (fpEntries.length > 1 || fpEntries[0] !== 'base/assets/fingerprint') {
    errors.push(
      `Dogfood Android .aab archive has ambiguous or unexpected fingerprint entries (${fpEntries.length}): ${fpEntries.join(', ')}`,
    );
  }

  if (embeddedConfigPath !== undefined) {
    errors.push(
      ...validateEmbeddedAppConfigFile({
        embeddedConfigPath,
        identity,
        platform: 'android',
        hostAppId,
        dogfoodOtaEnabled,
        allowTestOtaConfig,
        expectedUpdatesUrl,
        expectedGitSha,
      }),
    );
  }

  if (fingerprintFilePath !== undefined) {
    if (!fs.existsSync(fingerprintFilePath)) {
      errors.push(`Android extracted fingerprint file not found at "${fingerprintFilePath}"`);
    } else {
      const actualFp = fs.readFileSync(fingerprintFilePath, 'utf8').trim();
      if (!actualFp) {
        errors.push(`Android extracted fingerprint file at "${fingerprintFilePath}" is empty`);
      } else if (expectedRuntimeVersion && actualFp !== expectedRuntimeVersion) {
        errors.push(
          `Android archived base/assets/fingerprint ("${actualFp}") !== expected runtimeVersion "${expectedRuntimeVersion}"`,
        );
      }
    }
  } else if (dogfoodOtaEnabled) {
    errors.push(
      'Dogfood Android .aab archive verification requires fingerprintFilePath to verify base/assets/fingerprint parity',
    );
  }

  return errors;
}

/**
 * Inspects an Android `.aab` ZIP archive directly via `unzip`, validating its
 * ZIP entries (`base/assets/app.config` and `base/assets/fingerprint`), embedded
 * public `app.config`, and exact runtime fingerprint parity.
 */
export function validateAndroidAabArchive({
  aabPath,
  identity,
  hostAppId,
  dogfoodOtaEnabled = false,
  allowTestOtaConfig = false,
  expectedUpdatesUrl = DEFAULT_DOGFOOD_UPDATES_URL,
  expectedGitSha,
  expectedRuntimeVersion,
}) {
  if (!aabPath || typeof aabPath !== 'string' || !fs.existsSync(aabPath)) {
    return [`Android .aab archive not found at "${String(aabPath)}"`];
  }
  let rawEntries;
  try {
    rawEntries = execFileSync('unzip', ['-Z1', aabPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    return [
      `Unable to list entries of Android .aab archive "${aabPath}": ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
  const entries = rawEntries
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-aab-check-'));
  try {
    let embeddedConfigPath;
    if (entries.includes('base/assets/app.config')) {
      embeddedConfigPath = path.join(tmpDir, 'app.config');
      const configBytes = execFileSync('unzip', ['-p', aabPath, 'base/assets/app.config'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      fs.writeFileSync(embeddedConfigPath, configBytes);
    }

    let fingerprintFilePath;
    if (entries.includes('base/assets/fingerprint')) {
      fingerprintFilePath = path.join(tmpDir, 'fingerprint');
      const fpBytes = execFileSync('unzip', ['-p', aabPath, 'base/assets/fingerprint'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      fs.writeFileSync(fingerprintFilePath, fpBytes);
    }

    return validateAndroidAabEmbeddedConfigEntries({
      entries,
      embeddedConfigPath,
      fingerprintFilePath,
      identity,
      hostAppId,
      dogfoodOtaEnabled,
      allowTestOtaConfig,
      expectedUpdatesUrl,
      expectedGitSha,
      expectedRuntimeVersion,
    });
  } catch (error) {
    return [
      `Unable to extract entries from Android .aab archive "${aabPath}": ${error instanceof Error ? error.message : String(error)}`,
    ];
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function resolveExpectedCertificatePem({
  mobileRoot,
  dogfoodOtaEnabled,
  requireCertMaterial,
  expectedCertPath,
  env,
}) {
  if (!dogfoodOtaEnabled || !requireCertMaterial) {
    return { pem: undefined, errors: [] };
  }
  const rawPath =
    typeof expectedCertPath === 'string' && expectedCertPath.trim().length > 0
      ? expectedCertPath.trim()
      : typeof env?.[OUTPOST_MOBILE_OTA_CERT_PATH_ENV] === 'string' &&
          env[OUTPOST_MOBILE_OTA_CERT_PATH_ENV].trim().length > 0
        ? env[OUTPOST_MOBILE_OTA_CERT_PATH_ENV].trim()
        : null;
  if (rawPath) {
    const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(mobileRoot, rawPath);
    if (!fs.existsSync(absPath)) {
      return {
        pem: undefined,
        errors: [`Expected code-signing certificate not found at "${absPath}"`],
      };
    }
    return { pem: fs.readFileSync(absPath, 'utf8'), errors: [] };
  }
  const defaultPath = path.resolve(mobileRoot, DEFAULT_DOGFOOD_CERT_RELATIVE_PATH);
  if (fs.existsSync(defaultPath)) {
    return { pem: fs.readFileSync(defaultPath, 'utf8'), errors: [] };
  }
  return {
    pem: undefined,
    errors: [
      `Expected dogfood code-signing certificate not found at "${defaultPath}". ` +
        `Commit mobile/certs/certificate.pem or pass --expected-cert-path / ${OUTPOST_MOBILE_OTA_CERT_PATH_ENV} ` +
        `(with ${OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV}=1 for test fixtures).`,
    ],
  };
}

export function checkPrebuiltManifests({
  mobileRoot = DEFAULT_MOBILE_ROOT,
  iosDir,
  androidDir,
  mergedManifestPath,
  stringsXmlPath,
  expoPlistPath,
  fingerprintFilePath,
  embeddedConfigPath,
  iosAppBundlePath,
  aabPath,
  hostAppId,
  hostIdentityVariant,
  platform = 'all',
  variant,
  requireTeamId,
  requireGoogleServices,
  expectNotificationFiltering,
  expectMailClient,
  dogfoodOtaEnabled,
  allowTestOtaConfig,
  expectedUpdatesUrl,
  expectedCertPath,
  expectedCertificatePem,
  expectedGitSha,
  expectedRuntimeVersion,
  env = process.env,
} = {}) {
  if (platform !== 'all' && platform !== 'ios' && platform !== 'android') {
    throw new Error(`Invalid platform "${String(platform)}". Expected "all", "ios", or "android".`);
  }

  const resolvedVariant = resolveVariantName(variant ?? env.APP_VARIANT);
  const manifest = loadIdentityManifest(path.join(mobileRoot, 'identity.manifest.json'));
  const identity = resolveIdentity(manifest, resolvedVariant, env);

  const effectiveRequireTeamId = requireTeamId ?? env.OUTPOST_REQUIRE_TEAM_ID === '1';
  const effectiveRequireGoogleServices =
    requireGoogleServices ?? env.OUTPOST_REQUIRE_GOOGLE_SERVICES === '1';
  const effectiveExpectFiltering =
    expectNotificationFiltering ?? identity.entitlements.iosNotificationFiltering;
  const effectiveExpectMailClient = expectMailClient ?? identity.entitlements.iosMailClient;

  const effectiveDogfoodOta = dogfoodOtaEnabled ?? env[OUTPOST_MOBILE_DOGFOOD_OTA_ENV] === '1';
  const effectiveAllowTestOtaConfig =
    allowTestOtaConfig ?? env[OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV] === '1';
  const effectiveExpectedUpdatesUrl =
    expectedUpdatesUrl ??
    (typeof env[OUTPOST_MOBILE_UPDATES_URL_ENV] === 'string' &&
    env[OUTPOST_MOBILE_UPDATES_URL_ENV].trim().length > 0
      ? env[OUTPOST_MOBILE_UPDATES_URL_ENV].trim()
      : DEFAULT_DOGFOOD_UPDATES_URL);
  const effectiveExpectedGitSha =
    expectedGitSha ??
    (typeof env[OUTPOST_MOBILE_GIT_SHA_ENV] === 'string' &&
    env[OUTPOST_MOBILE_GIT_SHA_ENV].trim().length > 0
      ? env[OUTPOST_MOBILE_GIT_SHA_ENV].trim()
      : undefined);

  const errors = [];
  if (effectiveDogfoodOta && resolvedVariant !== 'production') {
    errors.push(
      `Dogfood OTA (${OUTPOST_MOBILE_DOGFOOD_OTA_ENV}=1) is forbidden on APP_VARIANT="${resolvedVariant}"`,
    );
  }
  errors.push(
    ...validateExpectedRuntimeVersionFormat(expectedRuntimeVersion, 'checkPrebuiltManifests'),
  );

  const hasArchiveTarget = Boolean(
    embeddedConfigPath || iosAppBundlePath || aabPath || fingerprintFilePath,
  );
  const hasArchiveOrStandaloneTarget = Boolean(hasArchiveTarget || expoPlistPath);
  const runPrebuiltDirChecks =
    !hasArchiveOrStandaloneTarget ||
    iosDir !== undefined ||
    androidDir !== undefined ||
    mergedManifestPath !== undefined;

  if (effectiveDogfoodOta && hasArchiveTarget && expectedRuntimeVersion === undefined) {
    errors.push(
      'Dogfood archive verification requires --expected-runtime-version (40-char lowercase hex fingerprint)',
    );
  }

  const checksNativeCert = Boolean(runPrebuiltDirChecks || expoPlistPath || iosAppBundlePath);

  let effectiveExpectedCertPem = expectedCertificatePem;
  if (effectiveExpectedCertPem === undefined) {
    const resolvedCert = resolveExpectedCertificatePem({
      mobileRoot,
      dogfoodOtaEnabled: effectiveDogfoodOta,
      requireCertMaterial: checksNativeCert,
      expectedCertPath,
      env,
    });
    effectiveExpectedCertPem = resolvedCert.pem;
    errors.push(...resolvedCert.errors);
  }

  const sharedOtaOpts = {
    dogfoodOtaEnabled: effectiveDogfoodOta,
    allowTestOtaConfig: effectiveAllowTestOtaConfig,
    expectedUpdatesUrl: effectiveExpectedUpdatesUrl,
    expectedCertificatePem: effectiveExpectedCertPem,
    expectedGitSha: effectiveExpectedGitSha,
    expectedRuntimeVersion,
    mobileRoot,
  };

  if (runPrebuiltDirChecks && (platform === 'all' || platform === 'android')) {
    errors.push(
      ...validatePrebuiltAndroidDir({
        androidDir: androidDir ?? path.join(mobileRoot, 'android'),
        identity,
        requireGoogleServices: effectiveRequireGoogleServices,
        mergedManifestPath,
        stringsXmlPath,
        fingerprintFilePath,
        shareModuleManifestPath: path.join(
          mobileRoot,
          'modules',
          'outpost-share',
          'android',
          'src',
          'main',
          'AndroidManifest.xml',
        ),
        documentsProviderModuleManifestPath: path.join(
          mobileRoot,
          'modules',
          'outpost-documents-provider',
          'android',
          'src',
          'main',
          'AndroidManifest.xml',
        ),
        ...sharedOtaOpts,
      }),
    );
  }

  if (runPrebuiltDirChecks && (platform === 'all' || platform === 'ios')) {
    errors.push(
      ...validatePrebuiltIosDir({
        iosDir: iosDir ?? path.join(mobileRoot, 'ios'),
        identity,
        requireTeamId: effectiveRequireTeamId,
        expectNotificationFiltering: effectiveExpectFiltering,
        expectMailClient: effectiveExpectMailClient,
        fingerprintFilePath,
        ...sharedOtaOpts,
      }),
    );
  }

  if (expoPlistPath) {
    if (!fs.existsSync(expoPlistPath)) {
      errors.push(`iOS Expo.plist not found at "${expoPlistPath}"`);
    } else {
      const resolvedFp =
        fingerprintFilePath && fs.existsSync(fingerprintFilePath)
          ? fs.readFileSync(fingerprintFilePath, 'utf8').trim()
          : undefined;
      errors.push(
        ...validateIosExpoPlistXml(readPlistXmlFile(expoPlistPath), {
          variant: identity.variant,
          ...sharedOtaOpts,
          resolvedFingerprintFromFile: resolvedFp,
          isArchive: Boolean(fingerprintFilePath || expectedRuntimeVersion),
        }),
      );
    }
  }

  if (iosAppBundlePath) {
    errors.push(
      ...validateIosArchivedAppBundle({
        appBundlePath: iosAppBundlePath,
        identity,
        hostAppId,
        hostIdentityVariant,
        ...sharedOtaOpts,
      }),
    );
  }

  if (aabPath) {
    errors.push(
      ...validateAndroidAabArchive({
        aabPath,
        identity,
        hostAppId,
        dogfoodOtaEnabled: effectiveDogfoodOta,
        allowTestOtaConfig: effectiveAllowTestOtaConfig,
        expectedUpdatesUrl: effectiveExpectedUpdatesUrl,
        expectedGitSha: effectiveExpectedGitSha,
        expectedRuntimeVersion,
      }),
    );
  }

  if (embeddedConfigPath) {
    errors.push(
      ...validateEmbeddedAppConfigFile({
        embeddedConfigPath,
        identity,
        platform,
        hostAppId,
        hostIdentityVariant,
        dogfoodOtaEnabled: effectiveDogfoodOta,
        allowTestOtaConfig: effectiveAllowTestOtaConfig,
        expectedUpdatesUrl: effectiveExpectedUpdatesUrl,
        expectedGitSha: effectiveExpectedGitSha,
      }),
    );
    if (effectiveDogfoodOta && platform === 'android' && !aabPath && !fingerprintFilePath) {
      errors.push(
        'Dogfood Android --embedded-config verification requires --fingerprint-file to assert runtimeVersion parity',
      );
    }
    if (fingerprintFilePath && !runPrebuiltDirChecks) {
      if (!fs.existsSync(fingerprintFilePath)) {
        errors.push(`Fingerprint file not found at "${fingerprintFilePath}"`);
      } else {
        const actualFp = fs.readFileSync(fingerprintFilePath, 'utf8').trim();
        if (!actualFp) {
          errors.push(`Fingerprint file at "${fingerprintFilePath}" is empty`);
        } else if (!effectiveDogfoodOta) {
          errors.push(
            `Non-dogfood build must not include archived fingerprint file ("${fingerprintFilePath}")`,
          );
        } else if (expectedRuntimeVersion && actualFp !== expectedRuntimeVersion) {
          errors.push(
            `Archived fingerprint ("${actualFp}") !== expected runtimeVersion "${expectedRuntimeVersion}"`,
          );
        }
      }
    }
  } else if (fingerprintFilePath && !runPrebuiltDirChecks && !expoPlistPath && !aabPath) {
    if (!fs.existsSync(fingerprintFilePath)) {
      errors.push(`Fingerprint file not found at "${fingerprintFilePath}"`);
    } else {
      const actualFp = fs.readFileSync(fingerprintFilePath, 'utf8').trim();
      if (!actualFp) {
        errors.push(`Fingerprint file at "${fingerprintFilePath}" is empty`);
      } else if (!effectiveDogfoodOta) {
        errors.push(
          `Non-dogfood build must not include archived fingerprint file ("${fingerprintFilePath}")`,
        );
      } else if (expectedRuntimeVersion && actualFp !== expectedRuntimeVersion) {
        errors.push(
          `Archived fingerprint ("${actualFp}") !== expected runtimeVersion "${expectedRuntimeVersion}"`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

function usage() {
  return [
    'Usage: node mobile/scripts/check-prebuilt-manifest.mjs [options]',
    '',
    'Options:',
    '  --platform <all|ios|android>       Platform(s) to validate (default: all)',
    '  --variant <production|development> App variant (default: APP_VARIANT or development)',
    '  --mobile-root <path>               Path to mobile/ directory',
    '  --ios-dir <path>                   Path to prebuilt ios/ directory',
    '  --android-dir <path>               Path to prebuilt android/ directory',
    '  --merged-manifest <path>           Optional Gradle merged AndroidManifest.xml to validate',
    '  --strings-xml <path>               Optional Android strings.xml to pair with --merged-manifest',
    '  --expo-plist <path>                Optional standalone iOS Expo.plist to validate',
    '  --fingerprint-file <path>          Optional archived fingerprint file (EXUpdates.bundle/fingerprint or base/assets/fingerprint)',
    '  --embedded-config <path>           Validate packaged Expo app.config (EXConstants.bundle/app.config or base/assets/app.config)',
    '  --ios-app-bundle <path>            Validate archived iOS .app bundle (EXConstants.bundle/app.config, Info.plist, Expo.plist, EXUpdates.bundle/fingerprint)',
    '  --aab <path>                       Validate packaged Android .aab ZIP archive (base/assets/app.config and base/assets/fingerprint)',
    '  --host-app-id <id>                 Host app native CFBundleIdentifier / applicationId to cross-check with --embedded-config / --aab',
    '  --host-variant <variant>           Optional host Info.plist OutpostIdentityVariant to cross-check with --embedded-config',
    '  --dogfood-ota                      Expect dogfood OTA enabled (or OUTPOST_MOBILE_DOGFOOD_OTA=1)',
    '  --allow-test-ota-config            Permit test certificate / non-default URL (or OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG=1)',
    '  --expected-runtime-version <hash>  Assert exact parity of archived EXUpdatesRuntimeVersion / fingerprint (40-char lowercase hex)',
    '  --expected-git-sha <sha>           Assert exact native commit SHA provenance (or OUTPOST_MOBILE_GIT_SHA)',
    '  --expected-updates-url <url>       Expected dogfood updates URL (or OUTPOST_MOBILE_UPDATES_URL)',
    '  --expected-cert-path <path>        Expected code-signing certificate PEM path (or OUTPOST_MOBILE_OTA_CERT_PATH)',
    '  --require-team-id                  Require Apple Team ID (or OUTPOST_REQUIRE_TEAM_ID=1)',
    '  --require-google-services          Require Firebase google-services.json + Gradle plugin (or OUTPOST_REQUIRE_GOOGLE_SERVICES=1)',
    '  --expect-notification-filtering    Require iOS notification filtering entitlement (default: manifest or OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING)',
    '  --expect-mail-client               Require iOS mail-client entitlement & mailto URL type (default: manifest or OUTPOST_ENABLE_IOS_MAIL_CLIENT)',
    '  -h, --help                         Show this help text',
  ].join('\n');
}

function requireArgValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--') || value.trim() === '') {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--platform':
        opts.platform = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--variant':
        opts.variant = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--mobile-root':
        opts.mobileRoot = path.resolve(requireArgValue(argv, i, arg));
        i += 1;
        break;
      case '--ios-dir':
        opts.iosDir = path.resolve(requireArgValue(argv, i, arg));
        i += 1;
        break;
      case '--android-dir':
        opts.androidDir = path.resolve(requireArgValue(argv, i, arg));
        i += 1;
        break;
      case '--merged-manifest':
        opts.mergedManifestPath = path.resolve(requireArgValue(argv, i, arg));
        i += 1;
        break;
      case '--strings-xml':
        opts.stringsXmlPath = path.resolve(requireArgValue(argv, i, arg));
        i += 1;
        break;
      case '--expo-plist':
        opts.expoPlistPath = path.resolve(requireArgValue(argv, i, arg));
        i += 1;
        break;
      case '--fingerprint-file':
        opts.fingerprintFilePath = path.resolve(requireArgValue(argv, i, arg));
        i += 1;
        break;
      case '--embedded-config':
        opts.embeddedConfigPath = path.resolve(requireArgValue(argv, i, arg));
        i += 1;
        break;
      case '--ios-app-bundle':
        opts.iosAppBundlePath = path.resolve(requireArgValue(argv, i, arg));
        i += 1;
        break;
      case '--aab':
        opts.aabPath = path.resolve(requireArgValue(argv, i, arg));
        i += 1;
        break;
      case '--host-app-id':
        opts.hostAppId = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--host-variant':
        opts.hostIdentityVariant = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--dogfood-ota':
        opts.dogfoodOtaEnabled = true;
        break;
      case '--allow-test-ota-config':
        opts.allowTestOtaConfig = true;
        break;
      case '--expected-runtime-version':
        opts.expectedRuntimeVersion = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--expected-git-sha':
        opts.expectedGitSha = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--expected-updates-url':
        opts.expectedUpdatesUrl = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--expected-cert-path':
        opts.expectedCertPath = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--require-team-id':
        opts.requireTeamId = true;
        break;
      case '--require-google-services':
        opts.requireGoogleServices = true;
        break;
      case '--expect-notification-filtering':
        opts.expectNotificationFiltering = true;
        break;
      case '--expect-mail-client':
        opts.expectMailClient = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage());
    process.exit(2);
  }

  if (opts.help) {
    console.log(usage());
    return;
  }

  try {
    const result = checkPrebuiltManifests(opts);
    if (!result.ok) {
      console.error('prebuilt native manifest check failed:');
      for (const err of result.errors) {
        console.error(`  - ${err}`);
      }
      process.exit(1);
    }
    const platformLabel = opts.platform ?? 'all';
    console.log(`prebuilt native manifest check passed (platform=${platformLabel}).`);
  } catch (error) {
    console.error(
      `prebuilt native manifest check errored: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
