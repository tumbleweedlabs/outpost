#!/usr/bin/env node
/**
 * Drift guard for mobile/identity.manifest.json, mobile/app.config.ts,
 * Expo config plugins (iOS/Android backup exclusion, Android release user-CA
 * network_security_config, test-only iOS helper target), and standalone
 * Stage B dependency resolution.
 *
 * Run via:
 *   npm --prefix mobile run check:manifest
 * Automatically invoked on `npm --prefix mobile test` (and CI `mobile-checks`).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { getConfig } = require('expo/config');

const {
  ANDROID_BACKUP_RULES_RELATIVE_PATH,
  ANDROID_BACKUP_RULES_RESOURCE,
  ANDROID_BLOCKED_PERMISSIONS,
  ANDROID_BUILD_CHANNEL_META_KEY,
  ANDROID_BUILD_CHANNEL_STRING_NAME,
  ANDROID_DATA_EXTRACTION_RULES_RELATIVE_PATH,
  ANDROID_DATA_EXTRACTION_RULES_RESOURCE,
  ANDROID_FIREBASE_MESSAGING_ACTION,
  ANDROID_GWP_ASAN_MODE,
  ANDROID_IMPORT_MIME_TYPES,
  ANDROID_MAILTO_INTENT_ACTIONS,
  ANDROID_NATIVE_GIT_SHA_META_KEY,
  ANDROID_NATIVE_GIT_SHA_STRING_NAME,
  ANDROID_WEBCAL_SCHEMES,
  ANDROID_NETWORK_SECURITY_CONFIG_RESOURCE,
  ANDROID_NETWORK_SECURITY_DEBUG_XML_RELATIVE_PATH,
  ANDROID_NETWORK_SECURITY_XML_RELATIVE_PATH,
  ANDROID_PUSH_SERVICE_NAME,
  ANDROID_PUSH_SERVICE_PRIORITY,
  ANDROID_REQUIRED_PERMISSIONS,
  APPLE_TEAM_ID_PATTERN,
  DEFAULT_DOGFOOD_CERT_RELATIVE_PATH,
  DEFAULT_DOGFOOD_UPDATES_URL,
  DOGFOOD_CODE_SIGNING_METADATA,
  IOS_ALLOWED_BACKGROUND_MODES,
  IOS_BACKGROUND_TASK_IDENTIFIERS,
  IOS_BUILD_CHANNEL_PLIST_KEY,
  IOS_IMPORT_DOCUMENT_TYPES,
  IOS_MAPS_QUERY_SCHEMES,
  IOS_BACKUP_EXCLUSION_SWIFT_FILENAME,
  IOS_MAIL_CLIENT_ENTITLEMENT,
  IOS_NATIVE_GIT_SHA_PLIST_KEY,
  IOS_NOTIFICATION_FILTERING_ENTITLEMENT,
  OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV,
  OUTPOST_MOBILE_BUILD_CHANNEL_ENV,
  OUTPOST_MOBILE_DOGFOOD_OTA_ENV,
  OUTPOST_MOBILE_GIT_SHA_ENV,
  OUTPOST_MOBILE_OTA_CERT_PATH_ENV,
  OUTPOST_MOBILE_UPDATES_URL_ENV,
  TEST_DOGFOOD_CERT_RELATIVE_PATH,
  buildEnabledIosExtensionTargetConfigs,
  buildIosHelperTargetConfig,
  loadIdentityManifest,
  resolveGoogleServicesFilePath,
  resolveIdentity,
  resolveVariantName,
  validateGoogleServicesJson,
} = require('../plugins');

const { loadNativeCompatMarker } = require('../fingerprint.config.js');

const EXPECTED_OAUTH_CLIENT_ID = 'outpost-mobile';
const EXPECTED_OAUTH_SCOPES = ['workspace:read', 'workspace:write', 'offline_access'];
const EXPECTED_OAUTH_REDIRECT_PATH = '/oauth/callback';
const EXPECTED_PUSH_RELAY_URL = 'https://push.outpost.tumbleweedlabs.com';
const EXPECTED_BACKUP_DOMAINS = ['root', 'file', 'database', 'sharedpref', 'external'];

const REQUIRED_STAGE_B_PACKAGES = [
  '@expo/fingerprint',
  '@outpost/api-client',
  '@tanstack/react-query',
  'eventsource-parser',
  'expo-application',
  'expo-audio',
  'expo-auth-session',
  'expo-camera',
  'expo-clipboard',
  'expo-crypto',
  'expo-device',
  'expo-document-picker',
  'expo-file-system',
  'expo-image-manipulator',
  'expo-image-picker',
  'expo-local-authentication',
  'expo-network',
  'expo-notifications',
  'expo-print',
  'expo-sharing',
  'expo-sqlite',
  'expo-task-manager',
  'expo-updates',
  'expo-video',
  'expo-web-browser',
  'openapi-fetch',
];

const CONFIG_MATRIX_ENV_KEYS = [
  'APP_VARIANT',
  'APPLE_TEAM_ID',
  OUTPOST_MOBILE_DOGFOOD_OTA_ENV,
  OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV,
  OUTPOST_MOBILE_UPDATES_URL_ENV,
  OUTPOST_MOBILE_OTA_CERT_PATH_ENV,
  OUTPOST_MOBILE_GIT_SHA_ENV,
  OUTPOST_MOBILE_BUILD_CHANNEL_ENV,
];

const MATRIX_TEST_FULL_GIT_SHA = '0012345abcdef0123456789abcdef0123456789a';

const USE_DOM_EDITOR_RELATIVE_PATHS = [
  'src/mail/composer-engine/ComposeEditorDom.tsx',
  'src/markdown-editor/MarkdownEditorDom.tsx',
];

const USE_DOM_HELPER_RELATIVE_DIRS = ['src/editor-dom'];
const USE_DOM_EXTRA_HELPER_FILES = ['src/markdown-editor/emoji-loader.ts'];

const EXPO_AUDIO_PLAYBACK_SERVICE = 'expo.modules.audio.service.AudioControlsService';
const OUTPOST_TUS_JOB_SERVICE = 'com.tumbleweedlabs.outpost.tus.OutpostTransferJobService';
const WORK_MANAGER_FOREGROUND_SERVICE = 'androidx.work.impl.foreground.SystemForegroundService';

// Matches Expo SDK 58's generated Swift AppDelegate template.
const EXPO_SDK_58_APP_DELEGATE_SWIFT = [
  'internal import Expo',
  'import React',
  'import ReactAppDependencyProvider',
  '',
  '@main',
  'class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {',
  '  var window: UIWindow?',
  '',
  '  public override func application(',
  '    _ application: UIApplication,',
  '    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil',
  '  ) -> Bool {',
  '    return super.application(application, didFinishLaunchingWithOptions: launchOptions)',
  '  }',
  '}',
  '',
].join('\n');

const SAMPLE_PODFILE = [
  "platform :ios, '16.4'",
  "target 'OutpostDev' do",
  '  use_expo_modules!',
  'end',
  '',
].join('\n');

function createBaseAndroidManifest() {
  return {
    manifest: {
      $: {
        'xmlns:android': 'http://schemas.android.com/apk/res/android',
      },
      queries: [],
      application: [
        {
          $: {
            'android:name': '.MainApplication',
          },
          // expo-video's plugin edits the launcher activity, as in a real prebuild.
          activity: [
            {
              $: { 'android:name': '.MainActivity' },
              'intent-filter': [
                {
                  action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }],
                  category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

function validateManifestInvariants(manifest, options = {}) {
  const errors = [];
  const requireTeamId = Boolean(options.requireTeamId);

  if (manifest.schemaVersion !== 1) {
    errors.push(`schemaVersion must be 1, got ${String(manifest.schemaVersion)}`);
  }

  if (manifest.publisher?.accountType !== 'individual') {
    errors.push('publisher.accountType must be "individual" (ADR-0035)');
  }

  const teamId = manifest.publisher?.iosTeamId;
  if (teamId !== null && teamId !== undefined) {
    if (typeof teamId !== 'string' || !APPLE_TEAM_ID_PATTERN.test(teamId)) {
      errors.push(
        `publisher.iosTeamId must be null or 10 uppercase alphanumerics, got "${String(teamId)}"`,
      );
    }
  } else if (requireTeamId) {
    errors.push('publisher.iosTeamId is required when OUTPOST_REQUIRE_TEAM_ID=1');
  }

  if (manifest.oauth?.clientId !== EXPECTED_OAUTH_CLIENT_ID) {
    errors.push(
      `oauth.clientId must be "${EXPECTED_OAUTH_CLIENT_ID}", got "${String(manifest.oauth?.clientId)}"`,
    );
  }

  const scopes = manifest.oauth?.scopes;
  if (
    !Array.isArray(scopes) ||
    scopes.length !== EXPECTED_OAUTH_SCOPES.length ||
    EXPECTED_OAUTH_SCOPES.some((scope, idx) => scopes[idx] !== scope)
  ) {
    errors.push(
      `oauth.scopes must equal [${EXPECTED_OAUTH_SCOPES.join(', ')}], got [${Array.isArray(scopes) ? scopes.join(', ') : String(scopes)}]`,
    );
  }

  if (manifest.oauth?.redirectPath !== EXPECTED_OAUTH_REDIRECT_PATH) {
    errors.push(
      `oauth.redirectPath must be "${EXPECTED_OAUTH_REDIRECT_PATH}", got "${String(manifest.oauth?.redirectPath)}"`,
    );
  }

  if (manifest.pushRelay?.url !== EXPECTED_PUSH_RELAY_URL) {
    errors.push(
      `pushRelay.url must be "${EXPECTED_PUSH_RELAY_URL}", got "${String(manifest.pushRelay?.url)}"`,
    );
  }

  if (typeof manifest.entitlements?.iosNotificationFiltering !== 'boolean') {
    errors.push(
      `entitlements.iosNotificationFiltering must be a boolean, got ${String(manifest.entitlements?.iosNotificationFiltering)}`,
    );
  }
  if (typeof manifest.entitlements?.iosMailClient !== 'boolean') {
    errors.push(
      `entitlements.iosMailClient must be a boolean, got ${String(manifest.entitlements?.iosMailClient)}`,
    );
  }

  const prod = manifest.variants?.production;
  const dev = manifest.variants?.development;
  if (!prod || !dev) {
    errors.push('variants must define both "production" and "development"');
    return errors;
  }

  if (prod.ios.bundleIdentifier === dev.ios.bundleIdentifier) {
    errors.push('production and development ios.bundleIdentifier must be distinct (ADR-0035)');
  }
  if (prod.android.applicationId === dev.android.applicationId) {
    errors.push('production and development android.applicationId must be distinct (ADR-0035)');
  }
  if (prod.ios.appGroup === dev.ios.appGroup) {
    errors.push('production and development ios.appGroup must be distinct');
  }
  if (prod.ios.keychainAccessGroup === dev.ios.keychainAccessGroup) {
    errors.push('production and development ios.keychainAccessGroup must be distinct');
  }
  if (prod.oauth.redirectUri === dev.oauth.redirectUri) {
    errors.push('production and development oauth.redirectUri must be distinct');
  }

  const expectedByVariant = {
    production: {
      bundleId: 'com.tumbleweedlabs.outpost',
      redirectUri: 'com.tumbleweedlabs.outpost:/oauth/callback',
    },
    development: {
      bundleId: 'com.tumbleweedlabs.outpost.dev',
      redirectUri: 'com.tumbleweedlabs.outpost.dev:/oauth/callback',
    },
  };

  for (const variantName of ['production', 'development']) {
    const variant = manifest.variants[variantName];
    const expected = expectedByVariant[variantName];
    const expectedAppGroup = `group.${expected.bundleId}`;
    const expectedKeychainGroup = `$(AppIdentifierPrefix)${expected.bundleId}`;

    if (variant.ios.bundleIdentifier !== expected.bundleId) {
      errors.push(
        `${variantName}.ios.bundleIdentifier must be "${expected.bundleId}", got "${variant.ios.bundleIdentifier}"`,
      );
    }
    if (variant.android.applicationId !== expected.bundleId) {
      errors.push(
        `${variantName}.android.applicationId must be "${expected.bundleId}", got "${variant.android.applicationId}"`,
      );
    }
    if (variant.ios.appGroup !== expectedAppGroup) {
      errors.push(
        `${variantName}.ios.appGroup must be "${expectedAppGroup}", got "${variant.ios.appGroup}"`,
      );
    }
    if (variant.ios.keychainAccessGroup !== expectedKeychainGroup) {
      errors.push(
        `${variantName}.ios.keychainAccessGroup must be "${expectedKeychainGroup}" (standard Team-ID group per ADR-0035), got "${variant.ios.keychainAccessGroup}"`,
      );
    }
    if (variant.oauth.scheme !== expected.bundleId) {
      errors.push(
        `${variantName}.oauth.scheme must be "${expected.bundleId}", got "${variant.oauth.scheme}"`,
      );
    }
    if (variant.oauth.redirectUri !== expected.redirectUri) {
      errors.push(
        `${variantName}.oauth.redirectUri must be "${expected.redirectUri}", got "${variant.oauth.redirectUri}"`,
      );
    }

    const targets = variant.ios.targets ?? {};
    if (!targets.app || !targets.app.enabled) {
      errors.push(`${variantName}.ios.targets.app must exist and be enabled`);
    }

    const expectedExtensions = {
      notificationServiceExtension: {
        suffix: 'notification-service',
        enabled: true,
      },
      shareExtension: {
        suffix: 'share',
        enabled: true,
      },
      fileProviderExtension: {
        suffix: 'file-provider',
        enabled: true,
      },
    };
    for (const [extKey, extRule] of Object.entries(expectedExtensions)) {
      const ext = targets[extKey];
      const expectedExtBundleId = `${expected.bundleId}.${extRule.suffix}`;
      if (!ext) {
        errors.push(`${variantName}.ios.targets.${extKey} must be defined`);
        continue;
      }
      if (ext.bundleIdentifier !== expectedExtBundleId) {
        errors.push(
          `${variantName}.ios.targets.${extKey}.bundleIdentifier must be "${expectedExtBundleId}", got "${String(ext.bundleIdentifier)}"`,
        );
      }
      if (ext.testOnly !== false) {
        errors.push(`${variantName}.ios.targets.${extKey}.testOnly must be false`);
      }
      if (Boolean(ext.enabled) !== extRule.enabled) {
        errors.push(
          `${variantName}.ios.targets.${extKey}.enabled must be ${String(extRule.enabled)}, got ${String(ext.enabled)}`,
        );
      }
    }

    for (const [targetKey, target] of Object.entries(targets)) {
      if (target.appGroup !== variant.ios.appGroup) {
        errors.push(
          `${variantName}.ios.targets.${targetKey}.appGroup ("${target.appGroup}") drifts from variant appGroup ("${variant.ios.appGroup}")`,
        );
      }
      if (target.keychainAccessGroup !== variant.ios.keychainAccessGroup) {
        errors.push(
          `${variantName}.ios.targets.${targetKey}.keychainAccessGroup ("${target.keychainAccessGroup}") drifts from variant keychainAccessGroup ("${variant.ios.keychainAccessGroup}")`,
        );
      }
      const validBundleId =
        targetKey === 'app'
          ? target.bundleIdentifier === variant.ios.bundleIdentifier
          : target.bundleIdentifier.startsWith(`${variant.ios.bundleIdentifier}.`);
      if (!validBundleId) {
        errors.push(
          `${variantName}.ios.targets.${targetKey}.bundleIdentifier ("${target.bundleIdentifier}") is not scoped under "${variant.ios.bundleIdentifier}"`,
        );
      }
      if (variantName === 'production' && target.testOnly) {
        errors.push(
          `production.ios.targets.${targetKey} is marked testOnly; test-only targets are forbidden in production`,
        );
      }
    }
  }

  const devHelper = dev.ios.targets?.authRefreshHelper;
  if (!devHelper || !devHelper.testOnly || !devHelper.enabled) {
    errors.push(
      'development.ios.targets.authRefreshHelper must be defined with testOnly=true and enabled=true for W0-B6b concurrent refresh verification',
    );
  }

  return errors;
}

function validateAndroidNetworkSecurityXml(xml, variant) {
  const errors = [];
  if (!xml.includes('<base-config cleartextTrafficPermitted="false">')) {
    errors.push(
      `${variant} main network_security_config.xml must disable cleartext traffic in base-config`,
    );
  }
  if (!xml.includes('<certificates src="system" />')) {
    errors.push(`${variant} main network_security_config.xml must trust system CAs`);
  }
  if (!xml.includes('<certificates src="user" />')) {
    errors.push(
      `${variant} main network_security_config.xml must trust user-installed CAs in release builds (ADR-0035)`,
    );
  }
  if (xml.includes('cleartextTrafficPermitted="true"')) {
    errors.push(`${variant} main network_security_config.xml must never permit cleartext traffic`);
  }
  return errors;
}

function validateBackupExclusionXml(backupRulesXml, dataExtractionRulesXml) {
  const errors = [];
  if (!backupRulesXml.includes('<full-backup-content>')) {
    errors.push('backup_rules.xml must contain <full-backup-content>');
  }
  if (!dataExtractionRulesXml.includes('<cloud-backup>')) {
    errors.push('data_extraction_rules.xml must contain <cloud-backup>');
  }
  if (!dataExtractionRulesXml.includes('<device-transfer>')) {
    errors.push('data_extraction_rules.xml must contain <device-transfer>');
  }

  const cloudSection =
    dataExtractionRulesXml.split('<cloud-backup>')[1]?.split('</cloud-backup>')[0] ?? '';
  const transferSection =
    dataExtractionRulesXml.split('<device-transfer>')[1]?.split('</device-transfer>')[0] ?? '';

  for (const domain of EXPECTED_BACKUP_DOMAINS) {
    const excludeTag = `<exclude domain="${domain}" path="." />`;
    if (!backupRulesXml.includes(excludeTag)) {
      errors.push(`backup_rules.xml is missing ${excludeTag}`);
    }
    if (!cloudSection.includes(excludeTag)) {
      errors.push(`data_extraction_rules.xml <cloud-backup> is missing ${excludeTag}`);
    }
    if (!transferSection.includes(excludeTag)) {
      errors.push(`data_extraction_rules.xml <device-transfer> is missing ${excludeTag}`);
    }
  }

  return errors;
}

function validateIosBackupExclusionSwift(swiftSource, appGroup) {
  const errors = [];
  if (!swiftSource.includes('URLResourceKey.isExcludedFromBackupKey')) {
    errors.push(
      'OutpostBackupExclusion.swift must set URLResourceKey.isExcludedFromBackupKey (NSURLIsExcludedFromBackupKey)',
    );
  }
  if (!swiftSource.includes('.documentDirectory')) {
    errors.push('OutpostBackupExclusion.swift must exclude .documentDirectory');
  }
  if (!swiftSource.includes('.applicationSupportDirectory')) {
    errors.push('OutpostBackupExclusion.swift must exclude .applicationSupportDirectory');
  }
  if (!swiftSource.includes(appGroup)) {
    errors.push(`OutpostBackupExclusion.swift must reference App Group "${appGroup}"`);
  }
  return errors;
}

function validateIosWave1InfoPlist(infoPlist, variant) {
  const errors = [];
  const bgModes = Array.isArray(infoPlist?.UIBackgroundModes) ? infoPlist.UIBackgroundModes : [];
  for (const required of IOS_ALLOWED_BACKGROUND_MODES) {
    if (!bgModes.includes(required)) {
      errors.push(`${variant} iOS Info.plist UIBackgroundModes must include "${required}"`);
    }
  }
  const allowedModes = new Set(IOS_ALLOWED_BACKGROUND_MODES);
  for (const mode of bgModes) {
    if (!allowedModes.has(mode)) {
      errors.push(
        `${variant} iOS Info.plist declares unexpected UIBackgroundModes entry "${String(mode)}"`,
      );
    }
  }

  const permittedIds = Array.isArray(infoPlist?.BGTaskSchedulerPermittedIdentifiers)
    ? infoPlist.BGTaskSchedulerPermittedIdentifiers
    : [];
  for (const requiredId of IOS_BACKGROUND_TASK_IDENTIFIERS) {
    if (!permittedIds.includes(requiredId)) {
      errors.push(
        `${variant} iOS Info.plist BGTaskSchedulerPermittedIdentifiers must include "${requiredId}"`,
      );
    }
  }
  if (permittedIds.includes('com.expo.modules.backgroundtask.processing')) {
    errors.push(
      `${variant} iOS Info.plist BGTaskSchedulerPermittedIdentifiers must not include legacy "com.expo.modules.backgroundtask.processing"`,
    );
  }

  const querySchemes = Array.isArray(infoPlist?.LSApplicationQueriesSchemes)
    ? infoPlist.LSApplicationQueriesSchemes
    : [];
  for (const scheme of IOS_MAPS_QUERY_SCHEMES) {
    if (!querySchemes.includes(scheme)) {
      errors.push(
        `${variant} iOS Info.plist LSApplicationQueriesSchemes must include "${scheme}" for the Maps chooser`,
      );
    }
  }

  if (
    typeof infoPlist?.NSCameraUsageDescription !== 'string' ||
    infoPlist.NSCameraUsageDescription.trim() === ''
  ) {
    errors.push(`${variant} iOS Info.plist must set a non-empty NSCameraUsageDescription`);
  }
  if (
    typeof infoPlist?.NSPhotoLibraryUsageDescription !== 'string' ||
    infoPlist.NSPhotoLibraryUsageDescription.trim() === ''
  ) {
    errors.push(`${variant} iOS Info.plist must set a non-empty NSPhotoLibraryUsageDescription`);
  }
  const micUsage = infoPlist?.NSMicrophoneUsageDescription;
  if (typeof micUsage !== 'string' || micUsage.trim() === '') {
    errors.push(
      `${variant} iOS Info.plist must set a non-empty NSMicrophoneUsageDescription for Drive video capture`,
    );
  } else if (!/video/i.test(micUsage) || !/Drive/.test(micUsage)) {
    // Library defaults ("Allow $(PRODUCT_NAME) to access your microphone") are not contextual.
    errors.push(
      `${variant} iOS Info.plist NSMicrophoneUsageDescription must explain Drive video capture`,
    );
  }
  const faceIdUsage = infoPlist?.NSFaceIDUsageDescription;
  if (typeof faceIdUsage !== 'string' || faceIdUsage.trim() === '') {
    errors.push(
      `${variant} iOS Info.plist must set a non-empty NSFaceIDUsageDescription for App Lock`,
    );
  } else if (!/app lock/i.test(faceIdUsage)) {
    // Library defaults ("Allow $(PRODUCT_NAME) to use Face ID") are not contextual.
    errors.push(`${variant} iOS Info.plist NSFaceIDUsageDescription must explain App Lock`);
  }

  return errors;
}

function validateAndroidManifestPermissions(androidManifest, variant) {
  const errors = [];
  const blockedSet = new Set(ANDROID_BLOCKED_PERMISSIONS);
  const usesPermissions = Array.isArray(androidManifest?.manifest?.['uses-permission'])
    ? androidManifest.manifest['uses-permission']
    : [];
  const usesPermissionsSdk23 = Array.isArray(androidManifest?.manifest?.['uses-permission-sdk-23'])
    ? androidManifest.manifest['uses-permission-sdk-23']
    : [];

  const removedNames = new Set();
  for (const entry of usesPermissions) {
    const name = entry?.$?.['android:name'];
    if (!name || !blockedSet.has(name)) continue;
    if (entry?.$?.['tools:node'] === 'remove') {
      removedNames.add(name);
    } else {
      errors.push(`${variant} AndroidManifest must not request restricted permission "${name}"`);
    }
  }

  for (const entry of usesPermissionsSdk23) {
    const name = entry?.$?.['android:name'];
    if (name && blockedSet.has(name) && entry?.$?.['tools:node'] !== 'remove') {
      errors.push(
        `${variant} AndroidManifest uses-permission-sdk-23 must not request restricted permission "${name}"`,
      );
    }
  }

  for (const permission of ANDROID_BLOCKED_PERMISSIONS) {
    if (!removedNames.has(permission)) {
      errors.push(`${variant} AndroidManifest must block "${permission}" with tools:node="remove"`);
    }
  }

  const activeNames = new Set(
    usesPermissions
      .filter((entry) => entry?.$?.['tools:node'] !== 'remove')
      .map((entry) => entry?.$?.['android:name'])
      .filter(Boolean),
  );
  for (const permission of ANDROID_REQUIRED_PERMISSIONS) {
    if (!activeNames.has(permission)) {
      errors.push(`${variant} AndroidManifest must declare "${permission}"`);
    }
  }

  const queryBlocks = Array.isArray(androidManifest?.manifest?.queries)
    ? androidManifest.manifest.queries
    : [];
  const hasIntentQuery = (action, scheme) =>
    queryBlocks.some(
      (block) =>
        Array.isArray(block?.intent) &&
        block.intent.some(
          (intent) =>
            Array.isArray(intent.action) &&
            intent.action.some((a) => a?.$?.['android:name'] === action) &&
            Array.isArray(intent.data) &&
            intent.data.some((d) => d?.$?.['android:scheme'] === scheme),
        ),
    );
  if (!hasIntentQuery('android.intent.action.DIAL', 'tel')) {
    errors.push(
      `${variant} AndroidManifest <queries> must declare ACTION_DIAL (android.intent.action.DIAL with tel: scheme)`,
    );
  }
  if (!hasIntentQuery('android.intent.action.VIEW', 'geo')) {
    errors.push(
      `${variant} AndroidManifest <queries> must declare ACTION_VIEW with geo: scheme for the Maps chooser`,
    );
  }

  const services = androidManifest?.manifest?.application?.[0]?.service ?? [];
  const audioService = services.find(
    (svc) => svc?.$?.['android:name'] === EXPO_AUDIO_PLAYBACK_SERVICE,
  );
  if (audioService?.$?.['android:foregroundServiceType'] !== 'mediaPlayback') {
    errors.push(
      `${variant} AndroidManifest must declare ${EXPO_AUDIO_PLAYBACK_SERVICE} with foregroundServiceType="mediaPlayback"`,
    );
  }

  const pushService = services.find(
    (svc) => svc?.$?.['android:name'] === ANDROID_PUSH_SERVICE_NAME,
  );
  if (!pushService) {
    errors.push(`${variant} AndroidManifest must declare ${ANDROID_PUSH_SERVICE_NAME}`);
  } else {
    if (pushService?.$?.['android:exported'] !== 'false') {
      errors.push(
        `${variant} AndroidManifest must declare ${ANDROID_PUSH_SERVICE_NAME} with android:exported="false"`,
      );
    }
    const hasPriorityZeroMessagingFilter = (pushService['intent-filter'] ?? []).some(
      (filter) =>
        filter?.$?.['android:priority'] === String(ANDROID_PUSH_SERVICE_PRIORITY) &&
        Array.isArray(filter.action) &&
        filter.action.some((a) => a?.$?.['android:name'] === ANDROID_FIREBASE_MESSAGING_ACTION),
    );
    if (!hasPriorityZeroMessagingFilter) {
      errors.push(
        `${variant} AndroidManifest ${ANDROID_PUSH_SERVICE_NAME} must declare ${ANDROID_FIREBASE_MESSAGING_ACTION} intent-filter at android:priority="${ANDROID_PUSH_SERVICE_PRIORITY}"`,
      );
    }
  }

  const mainActivity = (androidManifest?.manifest?.application?.[0]?.activity ?? []).find(
    (act) => act?.$?.['android:name'] === '.MainActivity',
  );
  const mainIntentFilters = Array.isArray(mainActivity?.['intent-filter'])
    ? mainActivity['intent-filter']
    : [];
  for (const actionName of ANDROID_MAILTO_INTENT_ACTIONS) {
    const hasMailtoFilter = mainIntentFilters.some(
      (filter) =>
        Array.isArray(filter?.action) &&
        filter.action.some((a) => a?.$?.['android:name'] === actionName) &&
        Array.isArray(filter?.data) &&
        filter.data.some((d) => d?.$?.['android:scheme'] === 'mailto') &&
        Array.isArray(filter?.category) &&
        filter.category.some((c) => c?.$?.['android:name'] === 'android.intent.category.DEFAULT') &&
        filter.category.some((c) => c?.$?.['android:name'] === 'android.intent.category.BROWSABLE'),
    );
    if (!hasMailtoFilter) {
      errors.push(
        `${variant} AndroidManifest .MainActivity must declare ${actionName} intent-filter for mailto: (DEFAULT + BROWSABLE)`,
      );
    }
  }

  for (const mimeType of ANDROID_IMPORT_MIME_TYPES) {
    const hasMimeFilter = mainIntentFilters.some(
      (filter) =>
        Array.isArray(filter?.action) &&
        filter.action.some((a) => a?.$?.['android:name'] === 'android.intent.action.VIEW') &&
        Array.isArray(filter?.data) &&
        filter.data.some((d) => d?.$?.['android:mimeType'] === mimeType) &&
        Array.isArray(filter?.category) &&
        filter.category.some((c) => c?.$?.['android:name'] === 'android.intent.category.DEFAULT'),
    );
    if (!hasMimeFilter) {
      errors.push(
        `${variant} AndroidManifest .MainActivity must declare ACTION_VIEW intent-filter for MIME type "${mimeType}"`,
      );
    }
  }

  for (const scheme of ANDROID_WEBCAL_SCHEMES) {
    const hasSchemeFilter = mainIntentFilters.some(
      (filter) =>
        Array.isArray(filter?.action) &&
        filter.action.some((a) => a?.$?.['android:name'] === 'android.intent.action.VIEW') &&
        Array.isArray(filter?.data) &&
        filter.data.some((d) => d?.$?.['android:scheme'] === scheme) &&
        Array.isArray(filter?.category) &&
        filter.category.some((c) => c?.$?.['android:name'] === 'android.intent.category.DEFAULT') &&
        filter.category.some((c) => c?.$?.['android:name'] === 'android.intent.category.BROWSABLE'),
    );
    if (!hasSchemeFilter) {
      errors.push(
        `${variant} AndroidManifest .MainActivity must declare ACTION_VIEW intent-filter for ${scheme}:// (DEFAULT + BROWSABLE)`,
      );
    }
  }

  return errors;
}

function parseXmlTags(xml, tagName) {
  const tags = [];
  const pattern = new RegExp(`<${tagName}(?=[\\s/>])([^>]*?)/?>`, 'g');
  for (const match of xml.matchAll(pattern)) {
    const attrs = {};
    for (const attr of match[1].matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)) {
      attrs[attr[1]] = attr[2];
    }
    tags.push(attrs);
  }
  return tags;
}

/**
 * Checks a local Expo module's library AndroidManifest.xml, which Gradle merges
 * into the app after prebuild (so app.config mods never see it).
 */
function validateNativeModuleAndroidManifest(moduleName, xml) {
  const errors = [];
  const label = `modules/${moduleName} AndroidManifest.xml`;
  const blockedSet = new Set(ANDROID_BLOCKED_PERMISSIONS);
  for (const tag of ['uses-permission', 'uses-permission-sdk-23']) {
    for (const attrs of parseXmlTags(xml, tag)) {
      const name = attrs['android:name'];
      if (name && blockedSet.has(name) && attrs['tools:node'] !== 'remove') {
        errors.push(`${label} must not request restricted permission "${name}"`);
      }
    }
  }

  if (moduleName === 'outpost-tus') {
    const services = parseXmlTags(xml, 'service');
    const jobService = services.find((svc) => svc['android:name'] === OUTPOST_TUS_JOB_SERVICE);
    if (!jobService || jobService['android:permission'] !== 'android.permission.BIND_JOB_SERVICE') {
      errors.push(
        `${label} must declare ${OUTPOST_TUS_JOB_SERVICE} guarded by android.permission.BIND_JOB_SERVICE`,
      );
    }
    if (jobService && jobService['android:exported'] !== 'false') {
      errors.push(`${label} must declare ${OUTPOST_TUS_JOB_SERVICE} with android:exported="false"`);
    }
    const workService = services.find(
      (svc) => svc['android:name'] === WORK_MANAGER_FOREGROUND_SERVICE,
    );
    if (workService?.['android:foregroundServiceType'] !== 'dataSync') {
      errors.push(
        `${label} must merge ${WORK_MANAGER_FOREGROUND_SERVICE} with foregroundServiceType="dataSync" for the pre-Android 14 transfer fallback`,
      );
    }
  }

  return errors;
}

function validateNativeModuleAndroidManifests(mobileRoot) {
  const errors = [];
  const modulesRoot = path.join(mobileRoot, 'modules');
  for (const moduleName of fs.readdirSync(modulesRoot).sort()) {
    const manifestPath = path.join(
      modulesRoot,
      moduleName,
      'android',
      'src',
      'main',
      'AndroidManifest.xml',
    );
    if (fs.existsSync(manifestPath)) {
      errors.push(
        ...validateNativeModuleAndroidManifest(moduleName, fs.readFileSync(manifestPath, 'utf8')),
      );
    } else if (moduleName === 'outpost-tus') {
      errors.push('modules/outpost-tus must ship android/src/main/AndroidManifest.xml');
    }
  }
  return errors;
}

async function runModIfPresent(modFn, baseModResults, modRequest, exp) {
  if (typeof modFn !== 'function') {
    return null;
  }
  const result = await modFn({
    ...exp,
    modRequest,
    modResults: baseModResults,
    modRawConfig: exp,
  });
  return result.modResults;
}

function withRestoredEnv(overrides, fn) {
  const keys = Array.from(new Set([...CONFIG_MATRIX_ENV_KEYS, ...Object.keys(overrides)]));
  const saved = {};
  for (const key of keys) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      process.env[key] = value;
    }
  }
  const restore = () => {
    for (const key of keys) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  };
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

function resolveMatrixCertRelativePath(mobileRoot, explicitCertPath) {
  if (typeof explicitCertPath === 'string' && explicitCertPath.trim().length > 0) {
    return explicitCertPath.trim();
  }
  const prodCertAbs = path.resolve(mobileRoot, DEFAULT_DOGFOOD_CERT_RELATIVE_PATH);
  if (fs.existsSync(prodCertAbs)) {
    return DEFAULT_DOGFOOD_CERT_RELATIVE_PATH;
  }
  return TEST_DOGFOOD_CERT_RELATIVE_PATH;
}

function findAndroidMetaData(androidManifest, name) {
  const entries = androidManifest?.manifest?.application?.[0]?.['meta-data'] ?? [];
  const match = entries.find((item) => item?.$?.['android:name'] === name);
  return match?.$?.['android:value'];
}

function findAndroidStringItem(stringsXml, name) {
  const entries = stringsXml?.resources?.string ?? [];
  const match = entries.find((item) => item?.$?.name === name);
  return match?._;
}

function hasLeadingUseDomDirective(source) {
  // Strip optional BOM, leading whitespace, and leading line/block comments only;
  // `'use dom'` / `"use dom"` must be the first executable directive statement.
  const withoutLeadingTrivia = source.replace(/^\uFEFF?(?:\s+|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*/, '');
  return /^(['"])use dom\1\s*(?:;|\r?\n|$)/.test(withoutLeadingTrivia);
}

function collectDomHelperFiles(mobileRoot) {
  const files = [];
  for (const relDir of USE_DOM_HELPER_RELATIVE_DIRS) {
    const absDir = path.join(mobileRoot, relDir);
    if (!fs.existsSync(absDir)) {
      continue;
    }
    for (const entry of fs.readdirSync(absDir).sort()) {
      if (!/\.(?:ts|tsx|js|jsx)$/.test(entry) || /\.test\./.test(entry)) {
        continue;
      }
      files.push(path.join(relDir, entry));
    }
  }
  for (const relFile of USE_DOM_EXTRA_HELPER_FILES) {
    if (fs.existsSync(path.join(mobileRoot, relFile))) {
      files.push(relFile);
    }
  }
  return files;
}

function validateDomEditorAssetBundling(mobileRoot) {
  const errors = [];
  const publicDir = path.join(mobileRoot, 'public');
  if (fs.existsSync(publicDir)) {
    errors.push(
      'mobile/public/ must not exist; Expo "use dom" editors must bundle all assets via module imports so OTA updates never depend on static public/ files',
    );
  }
  for (const relPath of USE_DOM_EDITOR_RELATIVE_PATHS) {
    const absPath = path.join(mobileRoot, relPath);
    if (!fs.existsSync(absPath)) {
      errors.push(`Missing required "use dom" editor file: ${relPath}`);
      continue;
    }
    const source = fs.readFileSync(absPath, 'utf8');
    if (!hasLeadingUseDomDirective(source)) {
      errors.push(`${relPath} must declare the "use dom" directive as its first statement`);
    }
    if (/['"]\/public\//.test(source) || source.includes('EXPO_DOM_BASE_URL')) {
      errors.push(
        `${relPath} must not reference static /public/ or EXPO_DOM_BASE_URL assets; import assets as modules instead`,
      );
    }
  }
  for (const relPath of collectDomHelperFiles(mobileRoot)) {
    const source = fs.readFileSync(path.join(mobileRoot, relPath), 'utf8');
    if (/['"]\/public\//.test(source) || source.includes('EXPO_DOM_BASE_URL')) {
      errors.push(
        `${relPath} must not reference static /public/ or EXPO_DOM_BASE_URL assets; import assets as modules instead`,
      );
    }
  }
  return errors;
}

async function validateEvaluatedVariant(mobileRoot, manifest, variant, options = {}) {
  const dogfoodOta = Boolean(options.dogfoodOta);
  const label = dogfoodOta ? `${variant} (dogfood OTA)` : variant;
  const expectedChannel =
    variant === 'development' ? 'development' : dogfoodOta ? 'dogfood' : 'release';
  const expectedGitSha =
    typeof options.gitSha === 'string' && options.gitSha.trim().length > 0
      ? options.gitSha.trim().toLowerCase()
      : dogfoodOta
        ? MATRIX_TEST_FULL_GIT_SHA
        : null;
  const certRelativePath = dogfoodOta
    ? resolveMatrixCertRelativePath(mobileRoot, options.certRelativePath)
    : null;
  const usesTestCertOverride =
    Boolean(certRelativePath) && certRelativePath !== DEFAULT_DOGFOOD_CERT_RELATIVE_PATH;
  const certPem = certRelativePath
    ? fs.readFileSync(path.resolve(mobileRoot, certRelativePath), 'utf8')
    : null;

  const errors = [];
  const envWithoutTeam = { ...process.env };
  delete envWithoutTeam.APPLE_TEAM_ID;
  const expected = resolveIdentity(manifest, variant, envWithoutTeam);

  const evalEnv = {
    APP_VARIANT: variant,
    [OUTPOST_MOBILE_DOGFOOD_OTA_ENV]: dogfoodOta ? '1' : '0',
    ...(usesTestCertOverride ? { [OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV]: '1' } : {}),
    ...(certRelativePath ? { [OUTPOST_MOBILE_OTA_CERT_PATH_ENV]: certRelativePath } : {}),
    ...(expectedGitSha ? { [OUTPOST_MOBILE_GIT_SHA_ENV]: expectedGitSha } : {}),
  };

  const { exp } = withRestoredEnv(evalEnv, () =>
    getConfig(mobileRoot, {
      skipSDKVersionRequirement: true,
      isPublicConfig: false,
      isModdedConfig: true,
    }),
  );

  if (exp.name !== expected.displayName) {
    errors.push(
      `${label} app.config name ("${exp.name}") !== manifest displayName ("${expected.displayName}")`,
    );
  }
  if (exp.scheme !== expected.oauth.scheme) {
    errors.push(
      `${label} app.config scheme ("${String(exp.scheme)}") !== manifest scheme ("${expected.oauth.scheme}")`,
    );
  }
  if (exp.ios?.bundleIdentifier !== expected.ios.bundleIdentifier) {
    errors.push(
      `${label} app.config ios.bundleIdentifier ("${String(exp.ios?.bundleIdentifier)}") !== manifest ("${expected.ios.bundleIdentifier}")`,
    );
  }
  if (exp.android?.package !== expected.android.applicationId) {
    errors.push(
      `${label} app.config android.package ("${String(exp.android?.package)}") !== manifest ("${expected.android.applicationId}")`,
    );
  }
  if (exp.android?.allowBackup !== false) {
    errors.push(`${label} app.config android.allowBackup must be false`);
  }

  // Validate compile-time dogfood OTA config and build provenance in app.config.
  const outpostBuild = exp.extra?.outpostBuild;
  if (!outpostBuild || typeof outpostBuild !== 'object') {
    errors.push(`${label} app.config is missing extra.outpostBuild`);
  } else {
    if (outpostBuild.channel !== expectedChannel) {
      errors.push(
        `${label} app.config extra.outpostBuild.channel ("${String(outpostBuild.channel)}") !== expected "${expectedChannel}"`,
      );
    }
    if (outpostBuild.dogfoodOtaEnabled !== dogfoodOta) {
      errors.push(
        `${label} app.config extra.outpostBuild.dogfoodOtaEnabled (${String(outpostBuild.dogfoodOtaEnabled)}) !== expected ${String(dogfoodOta)}`,
      );
    }
    if (expectedGitSha) {
      if (outpostBuild.gitSha !== expectedGitSha) {
        errors.push(
          `${label} app.config extra.outpostBuild.gitSha (${String(outpostBuild.gitSha)}) !== expected ${expectedGitSha}`,
        );
      }
    } else if (outpostBuild.gitSha !== undefined) {
      errors.push(
        `${label} app.config extra.outpostBuild.gitSha must be omitted when unset, got ${JSON.stringify(outpostBuild.gitSha)}`,
      );
    }
  }

  if (dogfoodOta) {
    if (exp.updates?.enabled !== true) {
      errors.push(`${label} app.config updates.enabled must be true`);
    }
    if (exp.updates?.url !== DEFAULT_DOGFOOD_UPDATES_URL) {
      errors.push(
        `${label} app.config updates.url ("${String(exp.updates?.url)}") !== "${DEFAULT_DOGFOOD_UPDATES_URL}"`,
      );
    }
    if (exp.updates?.checkAutomatically !== 'ON_ERROR_RECOVERY') {
      errors.push(
        `${label} app.config updates.checkAutomatically must be "ON_ERROR_RECOVERY", got "${String(exp.updates?.checkAutomatically)}"`,
      );
    }
    if (exp.updates?.fallbackToCacheTimeout !== 0) {
      errors.push(
        `${label} app.config updates.fallbackToCacheTimeout must be 0, got ${String(exp.updates?.fallbackToCacheTimeout)}`,
      );
    }
    if (exp.updates?.codeSigningCertificate !== certRelativePath) {
      errors.push(
        `${label} app.config updates.codeSigningCertificate ("${String(exp.updates?.codeSigningCertificate)}") !== "${certRelativePath}"`,
      );
    }
    if (
      exp.updates?.codeSigningMetadata?.keyid !== DOGFOOD_CODE_SIGNING_METADATA.keyid ||
      exp.updates?.codeSigningMetadata?.alg !== DOGFOOD_CODE_SIGNING_METADATA.alg
    ) {
      errors.push(
        `${label} app.config updates.codeSigningMetadata mismatch: ${JSON.stringify(exp.updates?.codeSigningMetadata)}`,
      );
    }
    if (typeof exp.runtimeVersion !== 'object' || exp.runtimeVersion?.policy !== 'fingerprint') {
      errors.push(
        `${label} app.config runtimeVersion must be { policy: "fingerprint" }, got ${JSON.stringify(exp.runtimeVersion)}`,
      );
    }
  } else {
    if (exp.updates?.enabled !== false) {
      errors.push(`${label} app.config updates.enabled must be false`);
    }
    if (exp.updates?.checkAutomatically !== 'NEVER') {
      errors.push(
        `${label} app.config updates.checkAutomatically must be "NEVER", got "${String(exp.updates?.checkAutomatically)}"`,
      );
    }
    if (exp.updates?.url !== undefined) {
      errors.push(`${label} app.config must not set updates.url when dogfood OTA is disabled`);
    }
    if (exp.updates?.codeSigningCertificate !== undefined) {
      errors.push(
        `${label} app.config must not set updates.codeSigningCertificate when dogfood OTA is disabled`,
      );
    }
    if (exp.updates?.codeSigningMetadata !== undefined) {
      errors.push(
        `${label} app.config must not set updates.codeSigningMetadata when dogfood OTA is disabled`,
      );
    }
    if (exp.runtimeVersion !== undefined) {
      errors.push(`${label} app.config must not set runtimeVersion when dogfood OTA is disabled`);
    }
  }

  // Assert required native file-writing and Xcode project mods are registered on app.config.
  if (typeof exp.mods?.android?.dangerous !== 'function') {
    errors.push(`${variant} app.config is missing android.dangerous mod`);
  }
  if (typeof exp.mods?.ios?.dangerous !== 'function') {
    errors.push(`${variant} app.config is missing ios.dangerous mod`);
  }
  if (typeof exp.mods?.ios?.xcodeproj !== 'function') {
    errors.push(`${variant} app.config is missing ios.xcodeproj mod`);
  }

  const projectName = expected.displayName.replace(/\s+/g, '');
  const tmpPlatformRoot = fs.mkdtempSync(path.join(os.tmpdir(), `outpost-manifest-${variant}-`));
  const iosPlatformRoot = path.join(tmpPlatformRoot, 'ios');
  const androidPlatformRoot = path.join(tmpPlatformRoot, 'android');

  try {
    fs.mkdirSync(iosPlatformRoot, { recursive: true });
    fs.mkdirSync(androidPlatformRoot, { recursive: true });

    const baseIosModRequest = {
      projectRoot: mobileRoot,
      platformProjectRoot: iosPlatformRoot,
      projectName,
      platform: 'ios',
      modName: 'test',
      introspect: false,
    };

    const baseAndroidModRequest = {
      projectRoot: mobileRoot,
      platformProjectRoot: androidPlatformRoot,
      projectName,
      platform: 'android',
      modName: 'test',
      introspect: false,
    };

    // Execute real iOS entitlements mod
    const entitlements = await runModIfPresent(
      exp.mods?.ios?.entitlements,
      {},
      { ...baseIosModRequest, modName: 'entitlements' },
      exp,
    );
    if (!entitlements) {
      errors.push(`${variant} app.config did not register an iOS entitlements mod`);
    } else {
      const appGroups = entitlements['com.apple.security.application-groups'];
      const keychainGroups = entitlements['keychain-access-groups'];
      if (!Array.isArray(appGroups) || !appGroups.includes(expected.ios.appGroup)) {
        errors.push(`${variant} iOS entitlements app group mismatch: ${JSON.stringify(appGroups)}`);
      }
      if (
        !Array.isArray(keychainGroups) ||
        !keychainGroups.includes(expected.ios.keychainAccessGroup)
      ) {
        errors.push(
          `${variant} iOS entitlements keychain group mismatch: ${JSON.stringify(keychainGroups)}`,
        );
      }
      if (
        entitlements['aps-environment'] !== 'development' &&
        entitlements['aps-environment'] !== 'production'
      ) {
        errors.push(
          `${variant} iOS entitlements must set aps-environment to "development" or "production", got "${String(entitlements['aps-environment'])}"`,
        );
      }
      const hasMailClientEnt = entitlements[IOS_MAIL_CLIENT_ENTITLEMENT] === true;
      const hasAnyMailClientKey = Object.prototype.hasOwnProperty.call(
        entitlements,
        IOS_MAIL_CLIENT_ENTITLEMENT,
      );
      if (expected.entitlements.iosMailClient && !hasMailClientEnt) {
        errors.push(
          `${variant} iOS entitlements must set ${IOS_MAIL_CLIENT_ENTITLEMENT} = true when iosMailClient is enabled`,
        );
      } else if (!expected.entitlements.iosMailClient && hasAnyMailClientKey) {
        errors.push(
          `${variant} iOS entitlements must not include ${IOS_MAIL_CLIENT_ENTITLEMENT} when iosMailClient is disabled`,
        );
      }
    }

    // Execute real iOS Info.plist mod
    const infoPlist = await runModIfPresent(
      exp.mods?.ios?.infoPlist,
      {},
      { ...baseIosModRequest, modName: 'infoPlist' },
      exp,
    );
    if (!infoPlist) {
      errors.push(`${variant} app.config did not register an iOS infoPlist mod`);
    } else {
      if (infoPlist.OutpostOAuthClientId !== expected.oauth.clientId) {
        errors.push(`${variant} iOS Info.plist OutpostOAuthClientId mismatch`);
      }
      if (infoPlist.OutpostOAuthRedirectUri !== expected.oauth.redirectUri) {
        errors.push(`${variant} iOS Info.plist OutpostOAuthRedirectUri mismatch`);
      }
      if (infoPlist.OutpostAppGroup !== expected.ios.appGroup) {
        errors.push(`${variant} iOS Info.plist OutpostAppGroup mismatch`);
      }
      if (infoPlist.OutpostKeychainAccessGroup !== expected.ios.keychainAccessGroup) {
        errors.push(`${variant} iOS Info.plist OutpostKeychainAccessGroup mismatch`);
      }
      if (infoPlist.ITSAppUsesNonExemptEncryption !== false) {
        errors.push(`${variant} iOS Info.plist must set ITSAppUsesNonExemptEncryption = false`);
      }
      const urlTypes = Array.isArray(infoPlist.CFBundleURLTypes) ? infoPlist.CFBundleURLTypes : [];
      const hasScheme = urlTypes.some(
        (entry) =>
          Array.isArray(entry.CFBundleURLSchemes) &&
          entry.CFBundleURLSchemes.includes(expected.oauth.scheme),
      );
      if (!hasScheme) {
        errors.push(
          `${variant} iOS Info.plist CFBundleURLTypes missing OAuth scheme "${expected.oauth.scheme}"`,
        );
      }
      const hasMailtoScheme = urlTypes.some(
        (entry) =>
          Array.isArray(entry.CFBundleURLSchemes) && entry.CFBundleURLSchemes.includes('mailto'),
      );
      if (expected.entitlements.iosMailClient && !hasMailtoScheme) {
        errors.push(
          `${variant} iOS Info.plist CFBundleURLTypes missing "mailto" scheme when iosMailClient is enabled`,
        );
      } else if (!expected.entitlements.iosMailClient && hasMailtoScheme) {
        errors.push(
          `${variant} iOS Info.plist CFBundleURLTypes must not include "mailto" scheme when iosMailClient is disabled`,
        );
      }
      if (Boolean(infoPlist.OutpostMailClientEnabled) !== expected.entitlements.iosMailClient) {
        errors.push(
          `${variant} iOS Info.plist OutpostMailClientEnabled (${String(infoPlist.OutpostMailClientEnabled)}) !== expected (${String(expected.entitlements.iosMailClient)})`,
        );
      }
      if (
        variant === 'production' &&
        infoPlist.NSAppTransportSecurity?.NSAllowsArbitraryLoads !== false
      ) {
        errors.push(
          'production iOS Info.plist must set NSAppTransportSecurity.NSAllowsArbitraryLoads = false',
        );
      }
      if (infoPlist.LSSupportsOpeningDocumentsInPlace === true) {
        errors.push(
          `${variant} iOS Info.plist must keep LSSupportsOpeningDocumentsInPlace = false`,
        );
      }
      const docTypes = Array.isArray(infoPlist.CFBundleDocumentTypes)
        ? infoPlist.CFBundleDocumentTypes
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
            errors.push(`${variant} iOS Info.plist CFBundleDocumentTypes is missing UTI "${uti}"`);
          } else if (matched.LSHandlerRank !== reqDocType.LSHandlerRank) {
            errors.push(
              `${variant} iOS Info.plist CFBundleDocumentTypes entry for "${uti}" must set LSHandlerRank = "${reqDocType.LSHandlerRank}", got "${String(matched.LSHandlerRank)}"`,
            );
          }
        }
      }
      errors.push(...validateIosWave1InfoPlist(infoPlist, variant));
      if (infoPlist[IOS_BUILD_CHANNEL_PLIST_KEY] !== expectedChannel) {
        errors.push(
          `${label} iOS Info.plist ${IOS_BUILD_CHANNEL_PLIST_KEY} ("${String(infoPlist[IOS_BUILD_CHANNEL_PLIST_KEY])}") !== "${expectedChannel}"`,
        );
      }
      if (expectedGitSha) {
        if (infoPlist[IOS_NATIVE_GIT_SHA_PLIST_KEY] !== expectedGitSha) {
          errors.push(
            `${label} iOS Info.plist ${IOS_NATIVE_GIT_SHA_PLIST_KEY} ("${String(infoPlist[IOS_NATIVE_GIT_SHA_PLIST_KEY])}") !== "${expectedGitSha}"`,
          );
        }
      } else if (infoPlist[IOS_NATIVE_GIT_SHA_PLIST_KEY] !== undefined) {
        errors.push(`${label} iOS Info.plist must omit ${IOS_NATIVE_GIT_SHA_PLIST_KEY} when unset`);
      }
    }

    // Execute real iOS Expo.plist mod (expo-updates)
    const expoPlist = await runModIfPresent(
      exp.mods?.ios?.expoPlist,
      {},
      { ...baseIosModRequest, modName: 'expoPlist' },
      exp,
    );
    if (!expoPlist) {
      errors.push(`${label} app.config did not register an iOS expoPlist mod`);
    } else if (dogfoodOta) {
      if (expoPlist.EXUpdatesEnabled !== true) {
        errors.push(`${label} iOS Expo.plist EXUpdatesEnabled must be true`);
      }
      if (expoPlist.EXUpdatesCheckOnLaunch !== 'ERROR_RECOVERY_ONLY') {
        errors.push(
          `${label} iOS Expo.plist EXUpdatesCheckOnLaunch must be "ERROR_RECOVERY_ONLY", got "${String(expoPlist.EXUpdatesCheckOnLaunch)}"`,
        );
      }
      if (expoPlist.EXUpdatesLaunchWaitMs !== 0) {
        errors.push(
          `${label} iOS Expo.plist EXUpdatesLaunchWaitMs must be 0, got ${String(expoPlist.EXUpdatesLaunchWaitMs)}`,
        );
      }
      if (expoPlist.EXUpdatesURL !== DEFAULT_DOGFOOD_UPDATES_URL) {
        errors.push(
          `${label} iOS Expo.plist EXUpdatesURL mismatch: "${String(expoPlist.EXUpdatesURL)}"`,
        );
      }
      if (expoPlist.EXUpdatesCodeSigningCertificate !== certPem) {
        errors.push(`${label} iOS Expo.plist EXUpdatesCodeSigningCertificate mismatch`);
      }
      if (
        expoPlist.EXUpdatesCodeSigningMetadata?.keyid !== DOGFOOD_CODE_SIGNING_METADATA.keyid ||
        expoPlist.EXUpdatesCodeSigningMetadata?.alg !== DOGFOOD_CODE_SIGNING_METADATA.alg
      ) {
        errors.push(`${label} iOS Expo.plist EXUpdatesCodeSigningMetadata mismatch`);
      }
      if (expoPlist.EXUpdatesRuntimeVersion !== 'file:fingerprint') {
        errors.push(
          `${label} iOS Expo.plist EXUpdatesRuntimeVersion must be "file:fingerprint", got "${String(expoPlist.EXUpdatesRuntimeVersion)}"`,
        );
      }
    } else {
      if (expoPlist.EXUpdatesEnabled !== false) {
        errors.push(`${label} iOS Expo.plist EXUpdatesEnabled must be false`);
      }
      if (expoPlist.EXUpdatesCheckOnLaunch !== 'NEVER') {
        errors.push(
          `${label} iOS Expo.plist EXUpdatesCheckOnLaunch must be "NEVER", got "${String(expoPlist.EXUpdatesCheckOnLaunch)}"`,
        );
      }
      for (const forbiddenKey of [
        'EXUpdatesURL',
        'EXUpdatesCodeSigningCertificate',
        'EXUpdatesCodeSigningMetadata',
        'EXUpdatesRuntimeVersion',
      ]) {
        if (expoPlist[forbiddenKey] !== undefined) {
          errors.push(
            `${label} iOS Expo.plist must not define ${forbiddenKey} when OTA is disabled`,
          );
        }
      }
    }

    // Execute real iOS AppDelegate mod against Expo SDK 58 Swift template
    const appDelegate = await runModIfPresent(
      exp.mods?.ios?.appDelegate,
      { path: 'AppDelegate.swift', language: 'swift', contents: EXPO_SDK_58_APP_DELEGATE_SWIFT },
      { ...baseIosModRequest, modName: 'appDelegate' },
      exp,
    );
    if (
      !appDelegate ||
      !appDelegate.contents.includes(
        `OutpostBackupExclusion.excludeAppStorageFromBackup(appGroup: "${expected.ios.appGroup}")`,
      )
    ) {
      errors.push(`${variant} iOS AppDelegate mod did not inject OutpostBackupExclusion hook`);
    }

    // Execute real AndroidManifest mod
    const androidManifest = await runModIfPresent(
      exp.mods?.android?.manifest,
      createBaseAndroidManifest(),
      { ...baseAndroidModRequest, modName: 'manifest' },
      exp,
    );
    const appAttrs = androidManifest?.manifest?.application?.[0]?.$;
    if (!appAttrs) {
      errors.push(`${variant} app.config did not produce an AndroidManifest <application> node`);
    } else {
      if (appAttrs['android:allowBackup'] !== 'false') {
        errors.push(`${variant} AndroidManifest must set android:allowBackup="false"`);
      }
      if (appAttrs['android:gwpAsanMode'] !== ANDROID_GWP_ASAN_MODE) {
        errors.push(
          `${variant} AndroidManifest must set android:gwpAsanMode="${ANDROID_GWP_ASAN_MODE}"`,
        );
      }
      if (appAttrs['android:fullBackupContent'] !== ANDROID_BACKUP_RULES_RESOURCE) {
        errors.push(
          `${variant} AndroidManifest must set android:fullBackupContent="${ANDROID_BACKUP_RULES_RESOURCE}"`,
        );
      }
      if (appAttrs['android:dataExtractionRules'] !== ANDROID_DATA_EXTRACTION_RULES_RESOURCE) {
        errors.push(
          `${variant} AndroidManifest must set android:dataExtractionRules="${ANDROID_DATA_EXTRACTION_RULES_RESOURCE}"`,
        );
      }
      if (appAttrs['android:networkSecurityConfig'] !== ANDROID_NETWORK_SECURITY_CONFIG_RESOURCE) {
        errors.push(
          `${variant} AndroidManifest must set android:networkSecurityConfig="${ANDROID_NETWORK_SECURITY_CONFIG_RESOURCE}"`,
        );
      }
      if (variant === 'production' && appAttrs['android:usesCleartextTraffic'] !== 'false') {
        errors.push('production AndroidManifest must set android:usesCleartextTraffic="false"');
      }
      errors.push(...validateAndroidManifestPermissions(androidManifest, variant));

      if (
        findAndroidMetaData(androidManifest, ANDROID_BUILD_CHANNEL_META_KEY) !==
        `@string/${ANDROID_BUILD_CHANNEL_STRING_NAME}`
      ) {
        errors.push(
          `${label} AndroidManifest must declare ${ANDROID_BUILD_CHANNEL_META_KEY}="@string/${ANDROID_BUILD_CHANNEL_STRING_NAME}"`,
        );
      }
      if (expectedGitSha) {
        if (
          findAndroidMetaData(androidManifest, ANDROID_NATIVE_GIT_SHA_META_KEY) !==
          `@string/${ANDROID_NATIVE_GIT_SHA_STRING_NAME}`
        ) {
          errors.push(
            `${label} AndroidManifest must declare ${ANDROID_NATIVE_GIT_SHA_META_KEY}="@string/${ANDROID_NATIVE_GIT_SHA_STRING_NAME}"`,
          );
        }
      } else if (
        findAndroidMetaData(androidManifest, ANDROID_NATIVE_GIT_SHA_META_KEY) !== undefined
      ) {
        errors.push(
          `${label} AndroidManifest must omit ${ANDROID_NATIVE_GIT_SHA_META_KEY} when unset`,
        );
      }

      if (dogfoodOta) {
        if (findAndroidMetaData(androidManifest, 'expo.modules.updates.ENABLED') !== 'true') {
          errors.push(`${label} AndroidManifest expo.modules.updates.ENABLED must be "true"`);
        }
        if (
          findAndroidMetaData(
            androidManifest,
            'expo.modules.updates.EXPO_UPDATES_CHECK_ON_LAUNCH',
          ) !== 'ERROR_RECOVERY_ONLY'
        ) {
          errors.push(
            `${label} AndroidManifest EXPO_UPDATES_CHECK_ON_LAUNCH must be "ERROR_RECOVERY_ONLY"`,
          );
        }
        if (
          findAndroidMetaData(
            androidManifest,
            'expo.modules.updates.EXPO_UPDATES_LAUNCH_WAIT_MS',
          ) !== '0'
        ) {
          errors.push(`${label} AndroidManifest EXPO_UPDATES_LAUNCH_WAIT_MS must be "0"`);
        }
        if (
          findAndroidMetaData(androidManifest, 'expo.modules.updates.EXPO_UPDATE_URL') !==
          DEFAULT_DOGFOOD_UPDATES_URL
        ) {
          errors.push(`${label} AndroidManifest EXPO_UPDATE_URL mismatch`);
        }
        if (
          findAndroidMetaData(androidManifest, 'expo.modules.updates.CODE_SIGNING_CERTIFICATE') !==
          certPem
        ) {
          errors.push(`${label} AndroidManifest CODE_SIGNING_CERTIFICATE mismatch`);
        }
        if (
          findAndroidMetaData(androidManifest, 'expo.modules.updates.CODE_SIGNING_METADATA') !==
          JSON.stringify(DOGFOOD_CODE_SIGNING_METADATA)
        ) {
          errors.push(`${label} AndroidManifest CODE_SIGNING_METADATA mismatch`);
        }
        if (
          findAndroidMetaData(androidManifest, 'expo.modules.updates.EXPO_RUNTIME_VERSION') !==
          '@string/expo_runtime_version'
        ) {
          errors.push(
            `${label} AndroidManifest EXPO_RUNTIME_VERSION must reference @string/expo_runtime_version`,
          );
        }
      } else {
        if (findAndroidMetaData(androidManifest, 'expo.modules.updates.ENABLED') !== 'false') {
          errors.push(`${label} AndroidManifest expo.modules.updates.ENABLED must be "false"`);
        }
        if (
          findAndroidMetaData(
            androidManifest,
            'expo.modules.updates.EXPO_UPDATES_CHECK_ON_LAUNCH',
          ) !== 'NEVER'
        ) {
          errors.push(`${label} AndroidManifest EXPO_UPDATES_CHECK_ON_LAUNCH must be "NEVER"`);
        }
        for (const forbiddenMeta of [
          'expo.modules.updates.EXPO_UPDATE_URL',
          'expo.modules.updates.CODE_SIGNING_CERTIFICATE',
          'expo.modules.updates.CODE_SIGNING_METADATA',
          'expo.modules.updates.EXPO_RUNTIME_VERSION',
        ]) {
          if (findAndroidMetaData(androidManifest, forbiddenMeta) !== undefined) {
            errors.push(
              `${label} AndroidManifest must not define ${forbiddenMeta} when OTA is disabled`,
            );
          }
        }
      }
    }

    // Execute real Android strings.xml mod (build provenance + expo_runtime_version)
    const stringsXml = await runModIfPresent(
      exp.mods?.android?.strings,
      { resources: { string: [] } },
      { ...baseAndroidModRequest, modName: 'strings' },
      exp,
    );
    if (!stringsXml) {
      errors.push(`${label} app.config did not register an Android strings mod`);
    } else {
      if (
        findAndroidStringItem(stringsXml, ANDROID_BUILD_CHANNEL_STRING_NAME) !== expectedChannel
      ) {
        errors.push(`${label} Android strings.xml ${ANDROID_BUILD_CHANNEL_STRING_NAME} mismatch`);
      }
      if (expectedGitSha) {
        if (
          findAndroidStringItem(stringsXml, ANDROID_NATIVE_GIT_SHA_STRING_NAME) !== expectedGitSha
        ) {
          errors.push(
            `${label} Android strings.xml ${ANDROID_NATIVE_GIT_SHA_STRING_NAME} mismatch`,
          );
        }
      } else if (
        findAndroidStringItem(stringsXml, ANDROID_NATIVE_GIT_SHA_STRING_NAME) !== undefined
      ) {
        errors.push(
          `${label} Android strings.xml must omit ${ANDROID_NATIVE_GIT_SHA_STRING_NAME} when unset`,
        );
      }
      if (dogfoodOta) {
        if (findAndroidStringItem(stringsXml, 'expo_runtime_version') !== 'file:fingerprint') {
          errors.push(
            `${label} Android strings.xml expo_runtime_version must be "file:fingerprint"`,
          );
        }
      } else if (findAndroidStringItem(stringsXml, 'expo_runtime_version') !== undefined) {
        errors.push(
          `${label} Android strings.xml must not define expo_runtime_version when OTA is disabled`,
        );
      }
    }

    // Execute real Android dangerous mod into temp directory and validate actual files written to disk
    if (typeof exp.mods?.android?.dangerous === 'function') {
      await runModIfPresent(
        exp.mods.android.dangerous,
        {},
        { ...baseAndroidModRequest, modName: 'dangerous' },
        exp,
      );

      const mainNetSecPath = path.join(
        androidPlatformRoot,
        ANDROID_NETWORK_SECURITY_XML_RELATIVE_PATH,
      );
      const debugNetSecPath = path.join(
        androidPlatformRoot,
        ANDROID_NETWORK_SECURITY_DEBUG_XML_RELATIVE_PATH,
      );
      const backupRulesPath = path.join(androidPlatformRoot, ANDROID_BACKUP_RULES_RELATIVE_PATH);
      const dataExtractionPath = path.join(
        androidPlatformRoot,
        ANDROID_DATA_EXTRACTION_RULES_RELATIVE_PATH,
      );

      if (!fs.existsSync(mainNetSecPath)) {
        errors.push(
          `${variant} android.dangerous did not write ${ANDROID_NETWORK_SECURITY_XML_RELATIVE_PATH}`,
        );
      } else {
        errors.push(
          ...validateAndroidNetworkSecurityXml(fs.readFileSync(mainNetSecPath, 'utf8'), variant),
        );
      }

      if (variant === 'production') {
        if (fs.existsSync(debugNetSecPath)) {
          errors.push(
            'production android.dangerous must not write debug network_security_config.xml',
          );
        }
      } else if (!fs.existsSync(debugNetSecPath)) {
        errors.push(
          'development android.dangerous must write debug network_security_config.xml overlay for LAN/Tailscale Metro',
        );
      } else {
        const debugXml = fs.readFileSync(debugNetSecPath, 'utf8');
        if (
          !debugXml.includes('cleartextTrafficPermitted="true"') ||
          !debugXml.includes('<certificates src="user" />')
        ) {
          errors.push(
            'development debug network_security_config.xml must allow Metro cleartext and trust user CAs',
          );
        }
      }

      if (!fs.existsSync(backupRulesPath) || !fs.existsSync(dataExtractionPath)) {
        errors.push(
          `${variant} android.dangerous did not write backup_rules.xml and data_extraction_rules.xml`,
        );
      } else {
        errors.push(
          ...validateBackupExclusionXml(
            fs.readFileSync(backupRulesPath, 'utf8'),
            fs.readFileSync(dataExtractionPath, 'utf8'),
          ),
        );
      }
    }

    // Execute real iOS dangerous mod into temp directory and validate actual Swift & helper target files on disk
    if (typeof exp.mods?.ios?.dangerous === 'function') {
      await runModIfPresent(
        exp.mods.ios.dangerous,
        {},
        { ...baseIosModRequest, modName: 'dangerous' },
        exp,
      );

      const backupSwiftPath = path.join(
        iosPlatformRoot,
        projectName,
        IOS_BACKUP_EXCLUSION_SWIFT_FILENAME,
      );
      if (!fs.existsSync(backupSwiftPath)) {
        errors.push(
          `${variant} ios.dangerous did not write ${IOS_BACKUP_EXCLUSION_SWIFT_FILENAME}`,
        );
      } else {
        errors.push(
          ...validateIosBackupExclusionSwift(
            fs.readFileSync(backupSwiftPath, 'utf8'),
            expected.ios.appGroup,
          ),
        );
      }

      const helper = buildIosHelperTargetConfig(expected);
      if (variant === 'production') {
        if (helper !== null) {
          errors.push('production build must not generate a test-only iOS helper target');
        }
        const unexpectedHelperDir = path.join(iosPlatformRoot, 'OutpostAuthRefreshHelper');
        if (fs.existsSync(unexpectedHelperDir)) {
          errors.push('production ios.dangerous must not write OutpostAuthRefreshHelper files');
        }
      } else if (!helper) {
        errors.push('development build must generate the test-only iOS authRefreshHelper target');
      } else {
        const helperDir = path.join(iosPlatformRoot, helper.targetName);
        const helperEntPath = path.join(helperDir, `${helper.targetName}.entitlements`);
        const helperPlistPath = path.join(helperDir, 'Info.plist');
        const helperSwiftPath = path.join(helperDir, 'AuthRefreshHelperApp.swift');

        if (
          !fs.existsSync(helperEntPath) ||
          !fs.existsSync(helperPlistPath) ||
          !fs.existsSync(helperSwiftPath)
        ) {
          errors.push(
            'development ios.dangerous did not write OutpostAuthRefreshHelper entitlements, Info.plist, and Swift entrypoint',
          );
        } else {
          const entitlementsPlist = fs.readFileSync(helperEntPath, 'utf8');
          if (!entitlementsPlist.includes(`<string>${expected.ios.appGroup}</string>`)) {
            errors.push('development iOS helper target entitlements missing matching App Group');
          }
          if (!entitlementsPlist.includes(`<string>${expected.ios.keychainAccessGroup}</string>`)) {
            errors.push(
              'development iOS helper target entitlements missing matching Keychain access group',
            );
          }
          const helperInfoPlist = fs.readFileSync(helperPlistPath, 'utf8');
          if (!helperInfoPlist.includes(`<string>${helper.bundleIdentifier}</string>`)) {
            errors.push(
              'development iOS helper target Info.plist missing matching bundle identifier',
            );
          }
          if (!helperInfoPlist.includes('<key>UIApplicationSceneManifest</key>')) {
            errors.push(
              'development iOS helper target Info.plist missing UIApplicationSceneManifest',
            );
          }
        }
      }

      const enabledExtensions = buildEnabledIosExtensionTargetConfigs(expected, process.env);
      if (!enabledExtensions.some((ext) => ext.extensionKey === 'notificationServiceExtension')) {
        errors.push(`${variant} build must configure the Notification Service Extension target`);
      }
      if (!enabledExtensions.some((ext) => ext.extensionKey === 'shareExtension')) {
        errors.push(`${variant} build must configure the Share Extension target`);
      }
      if (!enabledExtensions.some((ext) => ext.extensionKey === 'fileProviderExtension')) {
        errors.push(`${variant} build must configure the File Provider Extension target`);
      }
      for (const ext of enabledExtensions) {
        const extDir = path.join(iosPlatformRoot, ext.targetName);
        const extEntPath = path.join(extDir, `${ext.targetName}.entitlements`);
        const extPlistPath = path.join(extDir, 'Info.plist');
        const extSwiftPath = path.join(extDir, ext.defaultStubFilename);

        if (
          !fs.existsSync(extEntPath) ||
          !fs.existsSync(extPlistPath) ||
          !fs.existsSync(extSwiftPath)
        ) {
          errors.push(
            `${variant} ios.dangerous did not write ${ext.targetName} entitlements, Info.plist, and ${ext.defaultStubFilename}`,
          );
        } else {
          const extEntitlements = fs.readFileSync(extEntPath, 'utf8');
          if (!extEntitlements.includes(`<string>${expected.ios.appGroup}</string>`)) {
            errors.push(`${variant} iOS ${ext.targetName} entitlements missing matching App Group`);
          }
          if (!extEntitlements.includes(`<string>${expected.ios.keychainAccessGroup}</string>`)) {
            errors.push(
              `${variant} iOS ${ext.targetName} entitlements missing matching Keychain access group`,
            );
          }
          if (ext.extensionKey === 'notificationServiceExtension') {
            const hasFiltering = extEntitlements.includes(IOS_NOTIFICATION_FILTERING_ENTITLEMENT);
            if (ext.enableNotificationFiltering && !hasFiltering) {
              errors.push(
                `${variant} iOS NSE target entitlements missing ${IOS_NOTIFICATION_FILTERING_ENTITLEMENT} when iosNotificationFiltering is enabled`,
              );
            } else if (!ext.enableNotificationFiltering && hasFiltering) {
              errors.push(
                `${variant} iOS NSE target entitlements must not include ${IOS_NOTIFICATION_FILTERING_ENTITLEMENT} when iosNotificationFiltering is disabled`,
              );
            }
          }

          const extInfoPlist = fs.readFileSync(extPlistPath, 'utf8');
          if (!extInfoPlist.includes(`<string>${ext.bundleIdentifier}</string>`)) {
            errors.push(
              `${variant} iOS ${ext.targetName} Info.plist missing matching bundle identifier`,
            );
          }
          if (!extInfoPlist.includes('<string>XPC!</string>')) {
            errors.push(
              `${variant} iOS ${ext.targetName} Info.plist missing CFBundlePackageType XPC!`,
            );
          }
          if (!extInfoPlist.includes('<string>$(MARKETING_VERSION)</string>')) {
            errors.push(`${variant} iOS ${ext.targetName} Info.plist missing $(MARKETING_VERSION)`);
          }
          if (!extInfoPlist.includes('<string>$(CURRENT_PROJECT_VERSION)</string>')) {
            errors.push(
              `${variant} iOS ${ext.targetName} Info.plist missing $(CURRENT_PROJECT_VERSION)`,
            );
          }
          if (!extInfoPlist.includes(`<string>${ext.extensionPointIdentifier}</string>`)) {
            errors.push(
              `${variant} iOS ${ext.targetName} Info.plist missing ${ext.extensionPointIdentifier} extension point`,
            );
          }
          if (!extInfoPlist.includes(`<string>${ext.principalClass}</string>`)) {
            errors.push(
              `${variant} iOS ${ext.targetName} Info.plist missing ${ext.principalClass} principal class`,
            );
          }
          if (ext.extensionKey === 'shareExtension') {
            if (!extInfoPlist.includes('<key>NSExtensionActivationRule</key>')) {
              errors.push(
                `${variant} iOS ${ext.targetName} Info.plist missing NSExtensionActivationRule`,
              );
            }
            if (extInfoPlist.includes('TRUEPREDICATE')) {
              errors.push(`${variant} iOS ${ext.targetName} Info.plist must not use TRUEPREDICATE`);
            }
            if (!extInfoPlist.includes(`<string>${expected.oauth.scheme}</string>`)) {
              errors.push(`${variant} iOS ${ext.targetName} Info.plist missing OutpostOAuthScheme`);
            }
            if (!extInfoPlist.includes('<key>NSFaceIDUsageDescription</key>')) {
              errors.push(
                `${variant} iOS ${ext.targetName} Info.plist missing NSFaceIDUsageDescription`,
              );
            }
          }
          if (ext.extensionKey === 'fileProviderExtension') {
            if (!extInfoPlist.includes('<key>NSExtensionFileProviderSupportsEnumeration</key>')) {
              errors.push(
                `${variant} iOS ${ext.targetName} Info.plist missing NSExtensionFileProviderSupportsEnumeration`,
              );
            }
            if (
              !extInfoPlist.includes(
                `<key>NSExtensionFileProviderDocumentGroup</key>\n    <string>${expected.ios.appGroup}</string>`,
              )
            ) {
              errors.push(
                `${variant} iOS ${ext.targetName} Info.plist must set NSExtensionFileProviderDocumentGroup to "${expected.ios.appGroup}"`,
              );
            }
          }
        }
      }
    }

    // Verify Podfile target registration for the development helper target (and absence in production)
    // and for every enabled extension target in both variants.
    const podfileResult = await runModIfPresent(
      exp.mods?.ios?.podfile,
      { path: 'Podfile', language: 'rb', contents: SAMPLE_PODFILE },
      { ...baseIosModRequest, modName: 'podfile' },
      exp,
    );
    if (variant === 'development') {
      if (
        !podfileResult ||
        !podfileResult.contents.includes("target 'OutpostAuthRefreshHelper' do")
      ) {
        errors.push('development ios.podfile mod must add target OutpostAuthRefreshHelper');
      }
    } else if (podfileResult?.contents?.includes("target 'OutpostAuthRefreshHelper' do")) {
      errors.push('production ios.podfile mod must not include target OutpostAuthRefreshHelper');
    }

    const enabledPodExtensions = buildEnabledIosExtensionTargetConfigs(expected, process.env);
    errors.push(
      ...validateExtensionPodfileTargets(
        podfileResult?.contents ?? '',
        enabledPodExtensions,
        variant,
      ),
    );
  } finally {
    fs.rmSync(tmpPlatformRoot, { recursive: true, force: true });
  }

  return errors;
}

function extractPodfileTargetBlock(podfileContents, targetName) {
  if (typeof podfileContents !== 'string') {
    return null;
  }
  const lines = podfileContents.split('\n');
  const escaped = targetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const targetStartRe = new RegExp(`^\\s*target\\s+['"]${escaped}['"]\\s+do\\b`);
  const blockOpenRe =
    /^\s*(?:if|unless|case|begin|def|class|module|target)\b|\bdo(?:\s*\|[^|]*\|)?\s*(?:#.*)?$/;
  const blockEndRe = /^\s*end\b/;

  const startIdx = lines.findIndex((line) => targetStartRe.test(line));
  if (startIdx === -1) {
    return null;
  }
  let depth = 0;
  for (let i = startIdx; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith('#')) {
      if (blockOpenRe.test(lines[i])) {
        depth += 1;
      }
      if (blockEndRe.test(lines[i])) {
        depth -= 1;
        if (depth === 0) {
          return lines.slice(startIdx, i + 1).join('\n');
        }
      }
    }
  }
  return null;
}

function validateExtensionPodfileTargets(podfileContents, enabledExtensions, variant) {
  const errors = [];
  for (const ext of enabledExtensions) {
    const targetBlock = extractPodfileTargetBlock(podfileContents, ext.targetName);
    if (!targetBlock) {
      errors.push(`${variant} ios.podfile mod must add target ${ext.targetName}`);
      continue;
    }
    if (!targetBlock.includes("pod 'OutpostAuthStoreCore'")) {
      errors.push(
        `${variant} ios.podfile mod must link pod 'OutpostAuthStoreCore' inside target ${ext.targetName}`,
      );
    }
    if (ext.extensionKey === 'notificationServiceExtension') {
      if (!targetBlock.includes("pod 'OutpostPushCore'")) {
        errors.push(
          `${variant} ios.podfile mod must link pod 'OutpostPushCore' inside target ${ext.targetName}`,
        );
      }
    }
    if (ext.extensionKey === 'shareExtension') {
      for (const requiredPod of ["pod 'OutpostTusCore'", "pod 'OutpostShare/Core'"]) {
        if (!targetBlock.includes(requiredPod)) {
          errors.push(
            `${variant} ios.podfile mod must link ${requiredPod} inside target ${ext.targetName}`,
          );
        }
      }
    }
    if (ext.extensionKey === 'fileProviderExtension') {
      for (const requiredPod of ["pod 'OutpostTusCore'", "pod 'OutpostFileProviderCore'"]) {
        if (!targetBlock.includes(requiredPod)) {
          errors.push(
            `${variant} ios.podfile mod must link ${requiredPod} inside target ${ext.targetName}`,
          );
        }
      }
    }
  }
  return errors;
}

function resolvePackageLocation(dep, mobileRoot) {
  try {
    return fs.realpathSync(require.resolve(dep, { paths: [mobileRoot] }));
  } catch (primaryErr) {
    const manifestInNodeModules = path.join(mobileRoot, 'node_modules', dep, 'package.json');
    if (fs.existsSync(manifestInNodeModules)) {
      return fs.realpathSync(manifestInNodeModules);
    }
    throw primaryErr;
  }
}

function validateStandaloneDependencies(mobileRoot) {
  const errors = [];
  const pkgPath = path.join(mobileRoot, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

  if (pkg.dependencies?.['@outpost/api-client'] !== 'file:../packages/api-client') {
    errors.push(
      'mobile/package.json must link "@outpost/api-client" to "file:../packages/api-client"',
    );
  }
  if (!pkg.scripts?.['test:integration']) {
    errors.push('mobile/package.json must register a "test:integration" script');
  }

  const repoRoot = path.resolve(mobileRoot, '..');
  const webRoot = path.join(repoRoot, 'web') + path.sep;

  for (const dep of REQUIRED_STAGE_B_PACKAGES) {
    if (!pkg.dependencies?.[dep]) {
      errors.push(`mobile/package.json is missing required Stage B dependency "${dep}"`);
      continue;
    }
    try {
      const resolved = resolvePackageLocation(dep, mobileRoot);
      if (resolved.startsWith(webRoot)) {
        errors.push(
          `Dependency "${dep}" resolved inside web/ (${resolved}); mobile/ must remain standalone`,
        );
      }
    } catch (error) {
      errors.push(
        `Unable to resolve "${dep}" from mobile/: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const tsconfig = JSON.parse(fs.readFileSync(path.join(mobileRoot, 'tsconfig.json'), 'utf8'));
  if (!tsconfig.compilerOptions?.paths?.['@outpost/api-client']) {
    errors.push('mobile/tsconfig.json must map "@outpost/api-client" in compilerOptions.paths');
  }

  const jestConfig = require(path.join(mobileRoot, 'jest.config.js'));
  if (!jestConfig.moduleNameMapper?.['^@outpost/api-client$']) {
    errors.push('mobile/jest.config.js must map "^@outpost/api-client$" in moduleNameMapper');
  }

  const metroConfigSource = fs.readFileSync(path.join(mobileRoot, 'metro.config.js'), 'utf8');
  if (!metroConfigSource.includes("'@outpost/api-client'")) {
    errors.push(
      'mobile/metro.config.js must configure "@outpost/api-client" in resolver.extraNodeModules',
    );
  }

  return errors;
}

function validateGoogleServicesConfig({
  mobileRoot,
  manifest,
  requireGoogleServices = false,
  env = process.env,
}) {
  const errors = [];
  const rawVariant = typeof env.APP_VARIANT === 'string' ? env.APP_VARIANT.trim() : '';
  const activeVariant = rawVariant.length > 0 ? resolveVariantName(rawVariant) : null;

  if (activeVariant) {
    try {
      const resolved = resolveGoogleServicesFilePath({
        projectRoot: mobileRoot,
        variant: activeVariant,
        requireGoogleServices,
        env,
      });
      if (resolved) {
        validateGoogleServicesJson(
          fs.readFileSync(resolved, 'utf8'),
          manifest.variants[activeVariant].android.applicationId,
        );
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
    return errors;
  }

  // When APP_VARIANT is unset, validate per-variant files against their own package ID,
  // and a shared file (e.g. root google-services.json or OUTPOST_GOOGLE_SERVICES_FILE)
  // against at least one declared variant package ID so a single-variant CI file still passes.
  const allAppIds = [
    manifest.variants.production.android.applicationId,
    manifest.variants.development.android.applicationId,
  ];
  const checkedPaths = new Map();
  for (const variant of ['production', 'development']) {
    try {
      const resolved = resolveGoogleServicesFilePath({
        projectRoot: mobileRoot,
        variant,
        requireGoogleServices,
        env,
      });
      if (!resolved) {
        continue;
      }
      const list = checkedPaths.get(resolved) ?? [];
      list.push(variant);
      checkedPaths.set(resolved, list);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      return errors;
    }
  }

  for (const [filePath, variants] of checkedPaths.entries()) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      if (variants.length === 1) {
        validateGoogleServicesJson(raw, manifest.variants[variants[0]].android.applicationId);
      } else {
        const parsed = validateGoogleServicesJson(raw);
        const matchesAny = parsed.client.some((entry) =>
          allAppIds.includes(entry?.client_info?.android_client_info?.package_name),
        );
        if (!matchesAny) {
          errors.push(
            `google-services.json at "${filePath}" does not contain a Firebase Android client matching any Outpost variant (${allAppIds.join(', ')}).`,
          );
        }
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  return errors;
}

async function validateConfigMatrix(mobileRoot, manifest) {
  const errors = [
    ...(await validateEvaluatedVariant(mobileRoot, manifest, 'production', { dogfoodOta: false })),
    ...(await validateEvaluatedVariant(mobileRoot, manifest, 'production', {
      dogfoodOta: true,
      gitSha: MATRIX_TEST_FULL_GIT_SHA,
    })),
    ...(await validateEvaluatedVariant(mobileRoot, manifest, 'development', { dogfoodOta: false })),
  ];

  // Forbidden matrix row: OUTPOST_MOBILE_DOGFOOD_OTA=1 + APP_VARIANT=development must hard-fail.
  const certRel = resolveMatrixCertRelativePath(mobileRoot);
  const usesTestCertOverride = certRel !== DEFAULT_DOGFOOD_CERT_RELATIVE_PATH;
  let rejectedForbidden = false;
  try {
    withRestoredEnv(
      {
        APP_VARIANT: 'development',
        [OUTPOST_MOBILE_DOGFOOD_OTA_ENV]: '1',
        ...(usesTestCertOverride ? { [OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG_ENV]: '1' } : {}),
        [OUTPOST_MOBILE_OTA_CERT_PATH_ENV]: certRel,
        [OUTPOST_MOBILE_GIT_SHA_ENV]: MATRIX_TEST_FULL_GIT_SHA,
      },
      () =>
        getConfig(mobileRoot, {
          skipSDKVersionRequirement: true,
          isPublicConfig: false,
          isModdedConfig: true,
        }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.includes(OUTPOST_MOBILE_DOGFOOD_OTA_ENV) &&
      message.includes('APP_VARIANT=production')
    ) {
      rejectedForbidden = true;
    } else {
      errors.push(
        `development + ${OUTPOST_MOBILE_DOGFOOD_OTA_ENV}=1 failed with unexpected error: ${message}`,
      );
      rejectedForbidden = true;
    }
  }
  if (!rejectedForbidden) {
    errors.push(
      `development + ${OUTPOST_MOBILE_DOGFOOD_OTA_ENV}=1 must hard-fail instead of evaluating app.config`,
    );
  }

  return errors;
}

function validateFingerprintAndNativeCompat(mobileRoot) {
  const errors = [];
  const configPath = path.join(mobileRoot, 'fingerprint.config.js');
  if (!fs.existsSync(configPath) || !fs.statSync(configPath).isFile()) {
    errors.push(`Missing shared @expo/fingerprint config at "${configPath}"`);
  }
  try {
    loadNativeCompatMarker(mobileRoot);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return errors;
}

async function runAllChecks({
  mobileRoot = path.resolve(__dirname, '..'),
  requireTeamId = process.env.OUTPOST_REQUIRE_TEAM_ID === '1',
  requireGoogleServices = process.env.OUTPOST_REQUIRE_GOOGLE_SERVICES === '1',
} = {}) {
  const manifestPath = path.join(mobileRoot, 'identity.manifest.json');
  const manifest = loadIdentityManifest(manifestPath);

  const googleServicesErrors = validateGoogleServicesConfig({
    mobileRoot,
    manifest,
    requireGoogleServices,
    env: process.env,
  });

  const errors = [
    ...validateManifestInvariants(manifest, { requireTeamId }),
    ...googleServicesErrors,
    ...validateStandaloneDependencies(mobileRoot),
    ...validateFingerprintAndNativeCompat(mobileRoot),
    ...validateDomEditorAssetBundling(mobileRoot),
    ...validateNativeModuleAndroidManifests(mobileRoot),
    ...(await validateConfigMatrix(mobileRoot, manifest)),
  ];

  return {
    ok: errors.length === 0,
    errors,
  };
}

if (require.main === module) {
  runAllChecks()
    .then((result) => {
      if (!result.ok) {
        console.error('mobile manifest check failed:');
        for (const error of result.errors) {
          console.error(`  - ${error}`);
        }
        process.exit(1);
      }
      console.log(
        'mobile manifest check passed (identity parity, config matrix, OTA gating, build provenance, backup exclusion, Android release user-CA config, helper target, permissions, native module manifests, "use dom" assets, standalone deps).',
      );
    })
    .catch((error) => {
      console.error('mobile manifest check errored:', error);
      process.exit(1);
    });
}

module.exports = {
  extractPodfileTargetBlock,
  runAllChecks,
  validateAndroidManifestPermissions,
  validateAndroidNetworkSecurityXml,
  validateBackupExclusionXml,
  validateConfigMatrix,
  validateDomEditorAssetBundling,
  validateEvaluatedVariant,
  validateExtensionPodfileTargets,
  validateFingerprintAndNativeCompat,
  validateGoogleServicesConfig,
  validateIosBackupExclusionSwift,
  validateIosWave1InfoPlist,
  validateManifestInvariants,
  validateNativeModuleAndroidManifest,
  validateStandaloneDependencies,
};
