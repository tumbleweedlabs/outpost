/** @jest-environment node */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ANDROID_BLOCKED_PERMISSIONS,
  ANDROID_REQUIRED_PERMISSIONS,
  IOS_ALLOWED_BACKGROUND_MODES,
  IOS_BACKGROUND_TASK_IDENTIFIERS,
  IOS_MAIL_CLIENT_ENTITLEMENT,
  IOS_NOTIFICATION_FILTERING_ENTITLEMENT,
  loadIdentityManifest,
  resolveIdentity,
} from '../plugins';
import {
  checkPrebuiltManifests,
  extractAndroidRuntimeVersion,
  extractIosArchivedRuntimeVersion,
  parseAndroidStringsXml,
  parsePlistXml,
  validateAndroidAabArchive,
  validateAndroidAabEmbeddedConfigEntries,
  validateAndroidDocumentsProviderModuleManifestXml,
  validateAndroidShareModuleManifestXml,
  validateAndroidStringsXml,
  validateEmbeddedAppConfig,
  validateEmbeddedAppConfigFile,
  validateIosArchivedAppBundle,
  validateIosExpoPlistXml,
  validatePrebuiltAndroidDir,
  validatePrebuiltAndroidManifestXml,
  validatePrebuiltIosDir,
  validatePrebuiltIosPlistAndEntitlements,
} from './check-prebuilt-manifest.mjs';

const SCRIPT_PATH = path.resolve(__dirname, 'check-prebuilt-manifest.mjs');
const MOBILE_ROOT = path.resolve(__dirname, '..');
const TEST_CERT_PATH = path.join(MOBILE_ROOT, 'certs', 'test-certificate.pem');
const TEST_CERT_PEM = fs.readFileSync(TEST_CERT_PATH, 'utf8');
const SAMPLE_DOGFOOD_GIT_SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const SAMPLE_RUNTIME_FINGERPRINT = '793a2841a24f4b762ac0a9641d02d366ecd492da';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildValidAndroidStringsXml(options?: {
  variant?: 'production' | 'development';
  dogfoodOta?: boolean;
  buildChannel?: string;
  gitSha?: string | null;
  runtimeVersion?: string | null;
}): string {
  const variant = options?.variant ?? 'production';
  const dogfoodOta = Boolean(options?.dogfoodOta);
  const channel =
    options?.buildChannel ??
    (variant === 'development' ? 'development' : dogfoodOta ? 'dogfood' : 'release');
  const gitSha =
    options?.gitSha !== undefined ? options.gitSha : dogfoodOta ? SAMPLE_DOGFOOD_GIT_SHA : null;
  const runtimeVersion =
    options?.runtimeVersion !== undefined
      ? options.runtimeVersion
      : dogfoodOta
        ? 'file:fingerprint'
        : null;

  const lines = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<resources>',
    `  <string name="app_name">${variant === 'development' ? 'Outpost Dev' : 'Outpost'}</string>`,
    `  <string name="outpost_build_channel" translatable="false">${channel}</string>`,
  ];
  if (gitSha !== null) {
    lines.push(`  <string name="outpost_native_git_sha" translatable="false">${gitSha}</string>`);
  }
  if (runtimeVersion !== null) {
    lines.push(
      `  <string name="expo_runtime_version" translatable="false">${runtimeVersion}</string>`,
    );
  }
  lines.push('</resources>');
  return `${lines.join('\n')}\n`;
}

function buildValidIosExpoPlistXml(options?: {
  dogfoodOta?: boolean;
  enabled?: boolean;
  checkOnLaunch?: string;
  launchWaitMs?: number;
  url?: string | null;
  certificatePem?: string | null;
  codeSigningMetadata?: Record<string, string> | null;
  runtimeVersion?: string | null;
  disableAntiBrickingMeasures?: boolean | null;
  requestHeaders?: Record<string, string> | null;
}): string {
  const dogfoodOta = Boolean(options?.dogfoodOta);
  const enabled = options?.enabled ?? dogfoodOta;
  const checkOnLaunch = options?.checkOnLaunch ?? (dogfoodOta ? 'ERROR_RECOVERY_ONLY' : 'NEVER');
  const launchWaitMs = options?.launchWaitMs ?? 0;
  const url =
    options?.url !== undefined
      ? options.url
      : dogfoodOta
        ? 'https://updates.outpost.tumbleweedlabs.com/api/manifest'
        : null;
  const certificatePem =
    options?.certificatePem !== undefined
      ? options.certificatePem
      : dogfoodOta
        ? TEST_CERT_PEM
        : null;
  const metadata =
    options?.codeSigningMetadata !== undefined
      ? options.codeSigningMetadata
      : dogfoodOta
        ? { keyid: 'main', alg: 'rsa-v1_5-sha256' }
        : null;
  const runtimeVersion =
    options?.runtimeVersion !== undefined
      ? options.runtimeVersion
      : dogfoodOta
        ? 'file:fingerprint'
        : null;

  const entries: string[] = [
    `  <key>EXUpdatesEnabled</key>\n  <${enabled ? 'true' : 'false'}/>`,
    `  <key>EXUpdatesCheckOnLaunch</key>\n  <string>${checkOnLaunch}</string>`,
    `  <key>EXUpdatesLaunchWaitMs</key>\n  <integer>${launchWaitMs}</integer>`,
  ];
  if (url !== null) {
    entries.push(`  <key>EXUpdatesURL</key>\n  <string>${escapeXmlAttr(url)}</string>`);
  }
  if (certificatePem !== null) {
    entries.push(
      `  <key>EXUpdatesCodeSigningCertificate</key>\n  <string>${escapeXmlAttr(certificatePem)}</string>`,
    );
  }
  if (metadata !== null) {
    const dictEntries = Object.entries(metadata)
      .map(
        ([k, v]) => `    <key>${escapeXmlAttr(k)}</key>\n    <string>${escapeXmlAttr(v)}</string>`,
      )
      .join('\n');
    entries.push(`  <key>EXUpdatesCodeSigningMetadata</key>\n  <dict>\n${dictEntries}\n  </dict>`);
  }
  if (runtimeVersion !== null) {
    entries.push(
      `  <key>EXUpdatesRuntimeVersion</key>\n  <string>${escapeXmlAttr(runtimeVersion)}</string>`,
    );
  }
  if (
    options?.disableAntiBrickingMeasures !== undefined &&
    options.disableAntiBrickingMeasures !== null
  ) {
    entries.push(
      `  <key>EXUpdatesDisableAntiBrickingMeasures</key>\n  <${options.disableAntiBrickingMeasures ? 'true' : 'false'}/>`,
    );
  }
  if (options?.requestHeaders !== undefined && options.requestHeaders !== null) {
    const headerEntries = Object.entries(options.requestHeaders)
      .map(
        ([k, v]) => `    <key>${escapeXmlAttr(k)}</key>\n    <string>${escapeXmlAttr(v)}</string>`,
      )
      .join('\n');
    entries.push(
      `  <key>EXUpdatesRequestHeaders</key>\n  <dict>${headerEntries ? `\n${headerEntries}\n  ` : ''}</dict>`,
    );
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${entries.join('\n')}
</dict>
</plist>
`;
}

function buildValidAndroidManifestXml(options?: {
  variant?: 'production' | 'development';
  extraPermissions?: string[];
  omitBlockedRemovals?: boolean;
  extraServices?: string[];
  extraMetaData?: string[];
  pushServicePriority?: string;
  pushServiceExported?: string;
  allowBackup?: string;
  gwpAsanMode?: string;
  usesCleartextTraffic?: string;
  omitMailtoSendto?: boolean;
  omitMailtoView?: boolean;
  omitImportMime?: string;
  omitWebcalScheme?: string;
  includeShareActivity?: boolean;
  shareActivityExported?: string;
  omitShareMultiple?: boolean;
  includeDocumentsProvider?: boolean;
  documentsProviderAuthority?: string;
  dogfoodOta?: boolean;
  updatesEnabled?: string;
  updatesCheckOnLaunch?: string;
  updatesLaunchWaitMs?: string;
  updatesUrl?: string | null;
  codeSigningCertPem?: string | null;
  codeSigningMetadata?: string | null;
  runtimeVersion?: string | null;
  buildChannelMetaValue?: string | null;
  nativeGitShaMetaValue?: string | null;
  xmlEscapeCertNewlines?: boolean;
}): string {
  const variant = options?.variant ?? 'production';
  const dogfoodOta = Boolean(options?.dogfoodOta);
  const blockedRemovals = options?.omitBlockedRemovals
    ? ''
    : ANDROID_BLOCKED_PERMISSIONS.map(
        (perm) => `  <uses-permission android:name="${perm}" tools:node="remove" />`,
      ).join('\n');
  const requiredPerms = ANDROID_REQUIRED_PERMISSIONS.map(
    (perm) => `  <uses-permission android:name="${perm}" />`,
  ).join('\n');
  const extraPerms = (options?.extraPermissions ?? []).join('\n');
  const priority = options?.pushServicePriority ?? '0';
  const exported = options?.pushServiceExported ?? 'false';
  const allowBackup = options?.allowBackup ?? 'false';
  const gwpAsanMode = options?.gwpAsanMode ?? 'never';
  const cleartext = options?.usesCleartextTraffic ?? (variant === 'production' ? 'false' : 'true');
  const extraServices = (options?.extraServices ?? []).join('\n');

  const updatesEnabled = options?.updatesEnabled ?? (dogfoodOta ? 'true' : 'false');
  const updatesCheckOnLaunch =
    options?.updatesCheckOnLaunch ?? (dogfoodOta ? 'ERROR_RECOVERY_ONLY' : 'NEVER');
  const updatesLaunchWaitMs = options?.updatesLaunchWaitMs ?? '0';
  const updatesUrl =
    options?.updatesUrl !== undefined
      ? options.updatesUrl
      : dogfoodOta
        ? 'https://updates.outpost.tumbleweedlabs.com/api/manifest'
        : null;
  const certPem =
    options?.codeSigningCertPem !== undefined
      ? options.codeSigningCertPem
      : dogfoodOta
        ? TEST_CERT_PEM
        : null;
  const signingMeta =
    options?.codeSigningMetadata !== undefined
      ? options.codeSigningMetadata
      : dogfoodOta
        ? JSON.stringify({ keyid: 'main', alg: 'rsa-v1_5-sha256' })
        : null;
  const runtimeVersion =
    options?.runtimeVersion !== undefined
      ? options.runtimeVersion
      : dogfoodOta
        ? '@string/expo_runtime_version'
        : null;
  const buildChannelMeta =
    options?.buildChannelMetaValue !== undefined
      ? options.buildChannelMetaValue
      : '@string/outpost_build_channel';
  const nativeGitShaMeta =
    options?.nativeGitShaMetaValue !== undefined
      ? options.nativeGitShaMetaValue
      : dogfoodOta
        ? '@string/outpost_native_git_sha'
        : null;

  const metaDataTags: string[] = [
    `    <meta-data android:name="expo.modules.updates.ENABLED" android:value="${updatesEnabled}" />`,
    `    <meta-data android:name="expo.modules.updates.EXPO_UPDATES_CHECK_ON_LAUNCH" android:value="${updatesCheckOnLaunch}" />`,
    `    <meta-data android:name="expo.modules.updates.EXPO_UPDATES_LAUNCH_WAIT_MS" android:value="${updatesLaunchWaitMs}" />`,
  ];
  if (updatesUrl !== null) {
    metaDataTags.push(
      `    <meta-data android:name="expo.modules.updates.EXPO_UPDATE_URL" android:value="${escapeXmlAttr(updatesUrl)}" />`,
    );
  }
  if (certPem !== null) {
    const encodedCert = options?.xmlEscapeCertNewlines
      ? escapeXmlAttr(certPem).replace(/\n/g, '&#10;')
      : escapeXmlAttr(certPem);
    metaDataTags.push(
      `    <meta-data android:name="expo.modules.updates.CODE_SIGNING_CERTIFICATE" android:value="${encodedCert}" />`,
    );
  }
  if (signingMeta !== null) {
    metaDataTags.push(
      `    <meta-data android:name="expo.modules.updates.CODE_SIGNING_METADATA" android:value="${escapeXmlAttr(signingMeta)}" />`,
    );
  }
  if (runtimeVersion !== null) {
    metaDataTags.push(
      `    <meta-data android:name="expo.modules.updates.EXPO_RUNTIME_VERSION" android:value="${escapeXmlAttr(runtimeVersion)}" />`,
    );
  }
  if (buildChannelMeta !== null) {
    metaDataTags.push(
      `    <meta-data android:name="com.tumbleweedlabs.outpost.BUILD_CHANNEL" android:value="${escapeXmlAttr(buildChannelMeta)}" />`,
    );
  }
  if (nativeGitShaMeta !== null) {
    metaDataTags.push(
      `    <meta-data android:name="com.tumbleweedlabs.outpost.NATIVE_GIT_SHA" android:value="${escapeXmlAttr(nativeGitShaMeta)}" />`,
    );
  }
  if (options?.extraMetaData) {
    metaDataTags.push(...options.extraMetaData);
  }
  const metaDataBlock = metaDataTags.join('\n');
  const sendtoFilter = options?.omitMailtoSendto
    ? ''
    : `      <intent-filter>
        <action android:name="android.intent.action.SENDTO" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="mailto" />
      </intent-filter>`;
  const viewFilter = options?.omitMailtoView
    ? ''
    : `      <intent-filter>
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="mailto" />
      </intent-filter>`;
  const importMimeFilters = ['text/calendar', 'text/vcard', 'text/x-vcard']
    .filter((mime) => mime !== options?.omitImportMime)
    .map(
      (mime) => `      <intent-filter>
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="content" />
        <data android:scheme="file" />
        <data android:mimeType="${mime}" />
      </intent-filter>`,
    )
    .join('\n');
  const webcalFilters = ['webcal', 'webcals']
    .filter((scheme) => scheme !== options?.omitWebcalScheme)
    .map(
      (scheme) => `      <intent-filter>
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="${scheme}" />
      </intent-filter>`,
    )
    .join('\n');
  const shareActivity = options?.includeShareActivity
    ? `    <activity
      android:name="com.tumbleweedlabs.outpost.share.OutpostShareActivity"
      android:exported="${options?.shareActivityExported ?? 'true'}">
      <intent-filter>
        <action android:name="android.intent.action.SEND" />
        <category android:name="android.intent.category.DEFAULT" />
        <data android:mimeType="text/plain" />
        <data android:mimeType="image/*" />
        <data android:mimeType="video/*" />
        <data android:mimeType="text/calendar" />
        <data android:mimeType="text/vcard" />
        <data android:mimeType="text/x-vcard" />
        <data android:mimeType="*/*" />
      </intent-filter>
${
  options?.omitShareMultiple
    ? ''
    : `      <intent-filter>
        <action android:name="android.intent.action.SEND_MULTIPLE" />
        <category android:name="android.intent.category.DEFAULT" />
        <data android:mimeType="text/plain" />
        <data android:mimeType="image/*" />
        <data android:mimeType="video/*" />
        <data android:mimeType="text/calendar" />
        <data android:mimeType="text/vcard" />
        <data android:mimeType="text/x-vcard" />
        <data android:mimeType="*/*" />
      </intent-filter>`
}
    </activity>`
    : '';
  const documentsProvider = options?.includeDocumentsProvider
    ? `    <provider
      android:name="com.tumbleweedlabs.outpost.documents.OutpostDocumentsProvider"
      android:authorities="${
        options?.documentsProviderAuthority ??
        (variant === 'development'
          ? 'com.tumbleweedlabs.outpost.dev.documents'
          : 'com.tumbleweedlabs.outpost.documents')
      }"
      android:exported="true"
      android:grantUriPermissions="true"
      android:permission="android.permission.MANAGE_DOCUMENTS">
      <intent-filter>
        <action android:name="android.content.action.DOCUMENTS_PROVIDER" />
      </intent-filter>
    </provider>`
    : '';

  return `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
  xmlns:tools="http://schemas.android.com/tools">
  <uses-permission android:name="android.permission.INTERNET" />
${requiredPerms}
${blockedRemovals}
${extraPerms}
  <application
    android:name=".MainApplication"
    android:allowBackup="${allowBackup}"
    android:gwpAsanMode="${gwpAsanMode}"
    android:usesCleartextTraffic="${cleartext}"
    android:networkSecurityConfig="@xml/network_security_config">
${metaDataBlock}
    <activity android:name=".MainActivity" android:exported="true">
      <intent-filter>
        <action android:name="android.intent.action.MAIN" />
        <category android:name="android.intent.category.LAUNCHER" />
      </intent-filter>
${sendtoFilter}
${viewFilter}
${importMimeFilters}
${webcalFilters}
    </activity>
${shareActivity}
${documentsProvider}
    <service
      android:name="expo.modules.audio.service.AudioControlsService"
      android:foregroundServiceType="mediaPlayback"
      android:exported="false" />
    <service
      android:name="com.tumbleweedlabs.outpost.push.OutpostFirebaseMessagingService"
      android:exported="${exported}">
      <intent-filter android:priority="${priority}">
        <action android:name="com.google.firebase.MESSAGING_EVENT" />
      </intent-filter>
    </service>
${extraServices}
  </application>
</manifest>
`;
}

function buildValidMainInfoPlistXml(options?: {
  variant?: 'production' | 'development';
  backgroundModes?: string[];
  bgTaskIdentifiers?: string[];
  appGroup?: string;
  keychainGroup?: string;
  scheme?: string;
  allowsArbitraryLoads?: boolean;
  includeMailto?: boolean;
  faceIdUsageDescription?: string | null;
  omitDocumentTypes?: boolean;
  icsHandlerRank?: string;
  supportsOpeningDocumentsInPlace?: boolean;
  dogfoodOta?: boolean;
  buildChannel?: string | null;
  nativeGitSha?: string | null;
}): string {
  const variant = options?.variant ?? 'production';
  const dogfoodOta = Boolean(options?.dogfoodOta);
  const bundleId =
    variant === 'production' ? 'com.tumbleweedlabs.outpost' : 'com.tumbleweedlabs.outpost.dev';
  const buildChannel =
    options?.buildChannel !== undefined
      ? options.buildChannel
      : variant === 'development'
        ? 'development'
        : dogfoodOta
          ? 'dogfood'
          : 'release';
  const nativeGitSha =
    options?.nativeGitSha !== undefined
      ? options.nativeGitSha
      : dogfoodOta
        ? SAMPLE_DOGFOOD_GIT_SHA
        : null;
  const provenanceBlock = [
    buildChannel !== null
      ? `  <key>OutpostBuildChannel</key>\n  <string>${buildChannel}</string>`
      : '',
    nativeGitSha !== null
      ? `  <key>OutpostNativeGitSha</key>\n  <string>${nativeGitSha}</string>`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
  const modes = options?.backgroundModes ?? [...IOS_ALLOWED_BACKGROUND_MODES];
  const bgTaskIdentifiers = options?.bgTaskIdentifiers ?? [...IOS_BACKGROUND_TASK_IDENTIFIERS];
  const appGroup = options?.appGroup ?? `group.${bundleId}`;
  const keychainGroup = options?.keychainGroup ?? `$(AppIdentifierPrefix)${bundleId}`;
  const scheme = options?.scheme ?? bundleId;
  const faceIdBlock =
    options?.faceIdUsageDescription === null
      ? ''
      : `  <key>NSFaceIDUsageDescription</key>\n  <string>${
          options?.faceIdUsageDescription ??
          'Outpost uses Face ID to unlock the app when you enable App Lock.'
        }</string>`;
  const mailtoUrlType = options?.includeMailto
    ? `    <dict>
      <key>CFBundleURLName</key>
      <string>${bundleId}.mailto</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>mailto</string>
      </array>
    </dict>`
    : '';
  const atsBlock =
    variant === 'production'
      ? `  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <${options?.allowsArbitraryLoads ? 'true' : 'false'}/>
  </dict>`
      : '';
  const docTypesBlock = options?.omitDocumentTypes
    ? ''
    : `  <key>CFBundleDocumentTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeName</key>
      <string>iCalendar Event</string>
      <key>LSHandlerRank</key>
      <string>${options?.icsHandlerRank ?? 'Alternate'}</string>
      <key>LSItemContentTypes</key>
      <array>
        <string>public.calendar-event</string>
        <string>com.apple.ical.ics</string>
      </array>
    </dict>
    <dict>
      <key>CFBundleTypeName</key>
      <string>vCard Contact</string>
      <key>LSHandlerRank</key>
      <string>Alternate</string>
      <key>LSItemContentTypes</key>
      <array>
        <string>public.vcard</string>
      </array>
    </dict>
  </array>`;
  const inPlaceBlock = `  <key>LSSupportsOpeningDocumentsInPlace</key>
  <${options?.supportsOpeningDocumentsInPlace ? 'true' : 'false'}/>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>${scheme}</string>
      </array>
    </dict>
${mailtoUrlType}
  </array>
${docTypesBlock}
${inPlaceBlock}
  <key>UIBackgroundModes</key>
  <array>
${modes.map((m) => `    <string>${m}</string>`).join('\n')}
  </array>
  <key>BGTaskSchedulerPermittedIdentifiers</key>
  <array>
${bgTaskIdentifiers.map((id) => `    <string>${id}</string>`).join('\n')}
  </array>
${faceIdBlock}
  <key>OutpostOAuthClientId</key>
  <string>outpost-mobile</string>
  <key>OutpostOAuthRedirectUri</key>
  <string>${bundleId}:/oauth/callback</string>
  <key>ITSAppUsesNonExemptEncryption</key>
  <false/>
  <key>OutpostAppGroup</key>
  <string>${appGroup}</string>
  <key>OutpostKeychainAccessGroup</key>
  <string>${keychainGroup}</string>
  <key>OutpostMailClientEnabled</key>
  <${options?.includeMailto ? 'true' : 'false'}/>
${provenanceBlock}
${atsBlock}
</dict>
</plist>
`;
}

function buildValidMainEntitlementsXml(options?: {
  appGroups?: string[];
  keychainGroups?: string[];
  apsEnvironment?: string;
  includeMailClient?: boolean;
}): string {
  const appGroups = options?.appGroups ?? ['group.com.tumbleweedlabs.outpost'];
  const keychainGroups = options?.keychainGroups ?? [
    '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost',
  ];
  const aps = options?.apsEnvironment ?? 'development';
  const mailClientBlock = options?.includeMailClient
    ? `  <key>${IOS_MAIL_CLIENT_ENTITLEMENT}</key>\n  <true/>`
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>aps-environment</key>
  <string>${aps}</string>
  <key>com.apple.security.application-groups</key>
  <array>
${appGroups.map((g) => `    <string>${g}</string>`).join('\n')}
  </array>
  <key>keychain-access-groups</key>
  <array>
${keychainGroups.map((g) => `    <string>${g}</string>`).join('\n')}
  </array>
${mailClientBlock}
</dict>
</plist>
`;
}

function buildValidNseInfoPlistXml(options?: {
  bundleIdentifier?: string;
  appGroup?: string;
  keychainGroup?: string;
  filteringEnabled?: boolean;
  allowsArbitraryLoads?: boolean;
  shortVersion?: string;
  bundleVersion?: string;
}): string {
  const bundleId = options?.bundleIdentifier ?? 'com.tumbleweedlabs.outpost.notification-service';
  const appGroup = options?.appGroup ?? 'group.com.tumbleweedlabs.outpost';
  const keychainGroup =
    options?.keychainGroup ?? '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost';
  const shortVersion = options?.shortVersion ?? '$(MARKETING_VERSION)';
  const bundleVersion = options?.bundleVersion ?? '$(CURRENT_PROJECT_VERSION)';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}</string>
  <key>CFBundlePackageType</key>
  <string>XPC!</string>
  <key>CFBundleShortVersionString</key>
  <string>${shortVersion}</string>
  <key>CFBundleVersion</key>
  <string>${bundleVersion}</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionPointIdentifier</key>
    <string>com.apple.usernotifications.service</string>
    <key>NSExtensionPrincipalClass</key>
    <string>$(PRODUCT_MODULE_NAME).NotificationService</string>
  </dict>
  <key>OutpostAppGroup</key>
  <string>${appGroup}</string>
  <key>OutpostKeychainAccessGroup</key>
  <string>${keychainGroup}</string>
  <key>OutpostNotificationFilteringEnabled</key>
  <${options?.filteringEnabled ? 'true' : 'false'}/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <${options?.allowsArbitraryLoads ? 'true' : 'false'}/>
  </dict>
</dict>
</plist>
`;
}

function buildValidShareInfoPlistXml(options?: {
  bundleIdentifier?: string;
  appGroup?: string;
  keychainGroup?: string;
  oauthScheme?: string | null;
  faceIdUsageDescription?: string | null;
  activationRuleXml?: string;
}): string {
  const bundleId = options?.bundleIdentifier ?? 'com.tumbleweedlabs.outpost.share';
  const appGroup = options?.appGroup ?? 'group.com.tumbleweedlabs.outpost';
  const keychainGroup =
    options?.keychainGroup ?? '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost';
  const oauthSchemeBlock =
    options?.oauthScheme === null
      ? ''
      : `  <key>OutpostOAuthScheme</key>\n  <string>${
          options?.oauthScheme ?? 'com.tumbleweedlabs.outpost'
        }</string>`;
  const faceIdBlock =
    options?.faceIdUsageDescription === null
      ? ''
      : `  <key>NSFaceIDUsageDescription</key>\n  <string>${
          options?.faceIdUsageDescription ?? 'Unlock Outpost to choose a Drive folder when sharing.'
        }</string>`;
  const activationRule =
    options?.activationRuleXml ??
    `<dict>
        <key>NSExtensionActivationSupportsFileWithMaxCount</key>
        <integer>20</integer>
        <key>NSExtensionActivationSupportsText</key>
        <true/>
      </dict>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}</string>
  <key>CFBundlePackageType</key>
  <string>XPC!</string>
  <key>CFBundleShortVersionString</key>
  <string>$(MARKETING_VERSION)</string>
  <key>CFBundleVersion</key>
  <string>$(CURRENT_PROJECT_VERSION)</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionAttributes</key>
    <dict>
      <key>NSExtensionActivationRule</key>
      ${activationRule}
    </dict>
    <key>NSExtensionPointIdentifier</key>
    <string>com.apple.share-services</string>
    <key>NSExtensionPrincipalClass</key>
    <string>$(PRODUCT_MODULE_NAME).ShareViewController</string>
  </dict>
  <key>OutpostAppGroup</key>
  <string>${appGroup}</string>
  <key>OutpostKeychainAccessGroup</key>
  <string>${keychainGroup}</string>
${oauthSchemeBlock}
${faceIdBlock}
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <false/>
  </dict>
</dict>
</plist>
`;
}

function buildValidFileProviderInfoPlistXml(options?: {
  bundleIdentifier?: string;
  appGroup?: string;
  keychainGroup?: string;
  supportsEnumeration?: boolean;
  documentGroup?: string | null;
}): string {
  const bundleId = options?.bundleIdentifier ?? 'com.tumbleweedlabs.outpost.file-provider';
  const appGroup = options?.appGroup ?? 'group.com.tumbleweedlabs.outpost';
  const keychainGroup =
    options?.keychainGroup ?? '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost';
  const supportsEnum = options?.supportsEnumeration ?? true;
  const effectiveDocGroup = options?.documentGroup === undefined ? appGroup : options.documentGroup;
  const docGroupLine =
    effectiveDocGroup !== null
      ? `    <key>NSExtensionFileProviderDocumentGroup</key>\n    <string>${effectiveDocGroup}</string>\n`
      : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}</string>
  <key>CFBundlePackageType</key>
  <string>XPC!</string>
  <key>CFBundleShortVersionString</key>
  <string>$(MARKETING_VERSION)</string>
  <key>CFBundleVersion</key>
  <string>$(CURRENT_PROJECT_VERSION)</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionFileProviderSupportsEnumeration</key>
    <${supportsEnum ? 'true' : 'false'}/>
${docGroupLine}    <key>NSExtensionPointIdentifier</key>
    <string>com.apple.fileprovider-nonui</string>
    <key>NSExtensionPrincipalClass</key>
    <string>$(PRODUCT_MODULE_NAME).FileProviderExtension</string>
  </dict>
  <key>OutpostAppGroup</key>
  <string>${appGroup}</string>
  <key>OutpostKeychainAccessGroup</key>
  <string>${keychainGroup}</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <false/>
  </dict>
</dict>
</plist>
`;
}

function buildValidNseEntitlementsXml(options?: {
  appGroups?: string[];
  keychainGroups?: string[];
  includeFiltering?: boolean;
}): string {
  const appGroups = options?.appGroups ?? ['group.com.tumbleweedlabs.outpost'];
  const keychainGroups = options?.keychainGroups ?? [
    '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost',
  ];
  const filteringBlock = options?.includeFiltering
    ? `  <key>${IOS_NOTIFICATION_FILTERING_ENTITLEMENT}</key>\n  <true/>`
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.application-groups</key>
  <array>
${appGroups.map((g) => `    <string>${g}</string>`).join('\n')}
  </array>
  <key>keychain-access-groups</key>
  <array>
${keychainGroups.map((g) => `    <string>${g}</string>`).join('\n')}
  </array>
${filteringBlock}
</dict>
</plist>
`;
}

function buildValidShareExtensionsMap() {
  return {
    shareExtension: {
      infoPlistXml: buildValidShareInfoPlistXml(),
      entitlementsXml: buildValidNseEntitlementsXml({ includeFiltering: false }),
    },
    fileProviderExtension: {
      infoPlistXml: buildValidFileProviderInfoPlistXml(),
      entitlementsXml: buildValidNseEntitlementsXml({ includeFiltering: false }),
    },
  };
}

function writeValidPrebuiltDirs(
  root: string,
  options?: {
    variant?: 'production' | 'development';
    dogfoodOta?: boolean;
    teamId?: string;
    includeGoogleServices?: boolean;
    googleServicesPackage?: string;
    includeFiltering?: boolean;
    omitShareExtension?: boolean;
    omitFileProviderExtension?: boolean;
    omitExpoPlist?: boolean;
    omitStringsXml?: boolean;
    certificatePem?: string | null;
    gitSha?: string | null;
    runtimeVersion?: string | null;
  },
): { iosDir: string; androidDir: string } {
  const variant = options?.variant ?? 'production';
  const dogfoodOta = Boolean(options?.dogfoodOta);
  const projectName = variant === 'development' ? 'OutpostDev' : 'Outpost';
  const extPrefix = variant === 'development' ? 'OutpostDev' : 'Outpost';
  const bundleId =
    variant === 'development' ? 'com.tumbleweedlabs.outpost.dev' : 'com.tumbleweedlabs.outpost';
  const appGroup = `group.${bundleId}`;
  const keychainGroup = `$(AppIdentifierPrefix)${bundleId}`;
  const iosDir = path.join(root, 'ios');
  const androidDir = path.join(root, 'android');

  fs.mkdirSync(path.join(iosDir, projectName, 'Supporting'), { recursive: true });
  fs.mkdirSync(path.join(iosDir, `${extPrefix}NotificationService`), { recursive: true });
  fs.mkdirSync(path.join(iosDir, `${projectName}.xcodeproj`), { recursive: true });
  fs.writeFileSync(
    path.join(iosDir, projectName, 'Info.plist'),
    buildValidMainInfoPlistXml({
      variant,
      dogfoodOta,
      nativeGitSha: options?.gitSha,
    }),
  );
  if (!options?.omitExpoPlist) {
    fs.writeFileSync(
      path.join(iosDir, projectName, 'Supporting', 'Expo.plist'),
      buildValidIosExpoPlistXml({
        dogfoodOta,
        certificatePem: options?.certificatePem,
        runtimeVersion: options?.runtimeVersion,
      }),
    );
  }
  fs.writeFileSync(
    path.join(iosDir, projectName, `${projectName}.entitlements`),
    buildValidMainEntitlementsXml({
      appGroups: [appGroup],
      keychainGroups: [keychainGroup],
    }),
  );
  fs.writeFileSync(
    path.join(iosDir, `${extPrefix}NotificationService`, 'Info.plist'),
    buildValidNseInfoPlistXml({
      bundleIdentifier: `${bundleId}.notification-service`,
      appGroup,
      keychainGroup,
      filteringEnabled: options?.includeFiltering,
    }),
  );
  fs.writeFileSync(
    path.join(
      iosDir,
      `${extPrefix}NotificationService`,
      `${extPrefix}NotificationService.entitlements`,
    ),
    buildValidNseEntitlementsXml({
      appGroups: [appGroup],
      keychainGroups: [keychainGroup],
      includeFiltering: options?.includeFiltering,
    }),
  );
  if (!options?.omitShareExtension) {
    fs.mkdirSync(path.join(iosDir, `${extPrefix}ShareExtension`), { recursive: true });
    fs.writeFileSync(
      path.join(iosDir, `${extPrefix}ShareExtension`, 'Info.plist'),
      buildValidShareInfoPlistXml({
        bundleIdentifier: `${bundleId}.share`,
        appGroup,
        keychainGroup,
        oauthScheme: bundleId,
      }),
    );
    fs.writeFileSync(
      path.join(iosDir, `${extPrefix}ShareExtension`, `${extPrefix}ShareExtension.entitlements`),
      buildValidNseEntitlementsXml({
        appGroups: [appGroup],
        keychainGroups: [keychainGroup],
        includeFiltering: false,
      }),
    );
  }
  if (!options?.omitFileProviderExtension) {
    fs.mkdirSync(path.join(iosDir, `${extPrefix}FileProvider`), { recursive: true });
    fs.writeFileSync(
      path.join(iosDir, `${extPrefix}FileProvider`, 'Info.plist'),
      buildValidFileProviderInfoPlistXml({
        bundleIdentifier: `${bundleId}.file-provider`,
        appGroup,
        keychainGroup,
      }),
    );
    fs.writeFileSync(
      path.join(iosDir, `${extPrefix}FileProvider`, `${extPrefix}FileProvider.entitlements`),
      buildValidNseEntitlementsXml({
        appGroups: [appGroup],
        keychainGroups: [keychainGroup],
        includeFiltering: false,
      }),
    );
  }
  if (options?.teamId) {
    fs.writeFileSync(
      path.join(iosDir, `${projectName}.xcodeproj`, 'project.pbxproj'),
      `/* pbxproj */\nDEVELOPMENT_TEAM = ${options.teamId};\n`,
    );
  }

  fs.mkdirSync(path.join(androidDir, 'app', 'src', 'main', 'res', 'values'), { recursive: true });
  fs.writeFileSync(
    path.join(androidDir, 'app', 'src', 'main', 'AndroidManifest.xml'),
    buildValidAndroidManifestXml({
      variant,
      dogfoodOta,
      codeSigningCertPem: options?.certificatePem,
    }),
  );
  if (!options?.omitStringsXml) {
    fs.writeFileSync(
      path.join(androidDir, 'app', 'src', 'main', 'res', 'values', 'strings.xml'),
      buildValidAndroidStringsXml({
        variant,
        dogfoodOta,
        gitSha: options?.gitSha,
        runtimeVersion: options?.runtimeVersion,
      }),
    );
  }
  if (options?.includeGoogleServices) {
    fs.writeFileSync(
      path.join(androidDir, 'build.gradle'),
      `buildscript {\n  dependencies {\n    classpath('com.google.gms:google-services:4.4.4')\n  }\n}\n`,
    );
    fs.writeFileSync(
      path.join(androidDir, 'app', 'build.gradle'),
      `apply plugin: "com.android.application"\napply plugin: 'com.google.gms.google-services'\n`,
    );
    fs.writeFileSync(
      path.join(androidDir, 'app', 'google-services.json'),
      JSON.stringify({
        project_info: { project_id: 'outpost-test' },
        client: [
          {
            client_info: {
              android_client_info: {
                package_name: options.googleServicesPackage ?? bundleId,
              },
            },
          },
        ],
      }),
    );
  }

  return { iosDir, androidDir };
}

describe('mobile/scripts/check-prebuilt-manifest.mjs', () => {
  const manifest = loadIdentityManifest();
  const manifestWithoutTeam = {
    ...manifest,
    publisher: { ...manifest.publisher, iosTeamId: null },
  };
  const prodIdentityWithTeam = resolveIdentity(manifestWithoutTeam, 'production', {
    APPLE_TEAM_ID: 'AB12CD34EF',
  });
  const prodIdentityNoTeam = resolveIdentity(manifestWithoutTeam, 'production', {});

  it('parses nested XML plists including comments, booleans, arrays, dicts, and XML entities', () => {
    const parsed = parsePlistXml(`<?xml version="1.0" encoding="UTF-8"?>
      <!-- comment with <key>Fake</key> -->
      <plist version="1.0">
        <dict>
          <key>Title</key>
          <string>Outpost &amp; Mail</string>
          <key>Enabled</key>
          <true/>
          <key>Disabled</key>
          <false/>
          <key>List</key>
          <array>
            <string>one</string>
            <integer>42</integer>
          </array>
        </dict>
      </plist>`) as Record<string, unknown>;

    expect(parsed).toEqual({
      Title: 'Outpost & Mail',
      Enabled: true,
      Disabled: false,
      List: ['one', 42],
    });
  });

  describe('AndroidManifest.xml validation', () => {
    it('passes a valid prebuilt production AndroidManifest.xml', () => {
      const errors = validatePrebuiltAndroidManifestXml(buildValidAndroidManifestXml(), {
        variant: 'production',
      });
      expect(errors).toEqual([]);
    });

    it('rejects AndroidManifest.xml without android:gwpAsanMode="never"', () => {
      const withAlways = buildValidAndroidManifestXml({ gwpAsanMode: 'always' });
      expect(
        validatePrebuiltAndroidManifestXml(withAlways, { variant: 'production' }).some((e) =>
          e.includes('android:gwpAsanMode="never"'),
        ),
      ).toBe(true);

      const withoutAttr = buildValidAndroidManifestXml().replace(
        /\s*android:gwpAsanMode="never"/,
        '',
      );
      expect(
        validatePrebuiltAndroidManifestXml(withoutAttr, { variant: 'development' }).some((e) =>
          e.includes('android:gwpAsanMode="never"'),
        ),
      ).toBe(true);
    });

    it('rejects any active banned permission and ignores commented-out tags', () => {
      const commentedOnly = buildValidAndroidManifestXml({
        extraPermissions: [
          '<!-- <uses-permission android:name="android.permission.READ_CONTACTS" /> -->',
        ],
      });
      expect(validatePrebuiltAndroidManifestXml(commentedOnly, { variant: 'production' })).toEqual(
        [],
      );

      const withActiveBanned = buildValidAndroidManifestXml({
        extraPermissions: [
          '<uses-permission android:name="android.permission.READ_CONTACTS" />',
          '<uses-permission-sdk-23 android:name="android.permission.RECORD_AUDIO" />',
        ],
      });
      const errors = validatePrebuiltAndroidManifestXml(withActiveBanned, {
        variant: 'production',
      });
      expect(errors.some((e) => e.includes('READ_CONTACTS'))).toBe(true);
      expect(errors.some((e) => e.includes('RECORD_AUDIO'))).toBe(true);
    });

    it('rejects unexpected foreground services, mismatched foregroundServiceType, and unexpected FGS permissions', () => {
      const withUnexpectedFgs = buildValidAndroidManifestXml({
        extraPermissions: [
          '<uses-permission android:name="android.permission.FOREGROUND_SERVICE_LOCATION" />',
        ],
        extraServices: [
          '<service android:name="com.example.SneakyService" android:foregroundServiceType="location" />',
        ],
      });
      const errors = validatePrebuiltAndroidManifestXml(withUnexpectedFgs, {
        variant: 'production',
      });
      expect(errors.some((e) => e.includes('SneakyService'))).toBe(true);
      expect(errors.some((e) => e.includes('FOREGROUND_SERVICE_LOCATION'))).toBe(true);

      const withWorkManagerDataSync = buildValidAndroidManifestXml({
        extraServices: [
          '<service android:name="androidx.work.impl.foreground.SystemForegroundService" android:foregroundServiceType="dataSync" />',
        ],
      });
      expect(
        validatePrebuiltAndroidManifestXml(withWorkManagerDataSync, { variant: 'production' }),
      ).toEqual([]);
    });

    it('enforces OutpostFirebaseMessagingService at priority 0 with android:exported="false"', () => {
      const wrongPriority = buildValidAndroidManifestXml({ pushServicePriority: '-1' });
      const wrongExported = buildValidAndroidManifestXml({ pushServiceExported: 'true' });

      expect(
        validatePrebuiltAndroidManifestXml(wrongPriority, { variant: 'production' }).some((e) =>
          e.includes('priority'),
        ),
      ).toBe(true);
      expect(
        validatePrebuiltAndroidManifestXml(wrongExported, { variant: 'production' }).some((e) =>
          e.includes('exported'),
        ),
      ).toBe(true);
    });

    it('validates Firebase config presence and package match when OUTPOST_REQUIRE_GOOGLE_SERVICES=1', () => {
      const root = makeTempDir('outpost-prebuilt-android-');
      const { androidDir } = writeValidPrebuiltDirs(root, { includeGoogleServices: false });

      expect(
        validatePrebuiltAndroidDir({
          androidDir,
          identity: prodIdentityNoTeam,
          requireGoogleServices: false,
        }),
      ).toEqual([]);

      const missingFirebase = validatePrebuiltAndroidDir({
        androidDir,
        identity: prodIdentityNoTeam,
        requireGoogleServices: true,
      });
      expect(missingFirebase.some((e) => e.includes('google-services.json'))).toBe(true);

      const rootValid = makeTempDir('outpost-prebuilt-android-ok-');
      const { androidDir: validAndroidDir } = writeValidPrebuiltDirs(rootValid, {
        includeGoogleServices: true,
      });
      expect(
        validatePrebuiltAndroidDir({
          androidDir: validAndroidDir,
          identity: prodIdentityNoTeam,
          requireGoogleServices: true,
        }),
      ).toEqual([]);

      const rootWrongPkg = makeTempDir('outpost-prebuilt-android-badpkg-');
      const { androidDir: wrongPkgDir } = writeValidPrebuiltDirs(rootWrongPkg, {
        includeGoogleServices: true,
        googleServicesPackage: 'com.tumbleweedlabs.outpost.dev',
      });
      const wrongPkgErrors = validatePrebuiltAndroidDir({
        androidDir: wrongPkgDir,
        identity: prodIdentityNoTeam,
        requireGoogleServices: true,
      });
      expect(wrongPkgErrors.some((e) => e.includes('com.tumbleweedlabs.outpost'))).toBe(true);
    });

    it('validates a Gradle merged manifest without requiring tools:node="remove" directives', () => {
      const mergedXml = buildValidAndroidManifestXml({
        omitBlockedRemovals: true,
        includeShareActivity: true,
        includeDocumentsProvider: true,
      });
      expect(
        validatePrebuiltAndroidManifestXml(mergedXml, {
          variant: 'production',
          isMergedManifest: true,
        }),
      ).toEqual([]);

      const mergedWithoutShare = buildValidAndroidManifestXml({
        omitBlockedRemovals: true,
        includeShareActivity: false,
        includeDocumentsProvider: true,
      });
      expect(
        validatePrebuiltAndroidManifestXml(mergedWithoutShare, {
          variant: 'production',
          isMergedManifest: true,
        }).some((e) => e.includes('OutpostShareActivity')),
      ).toBe(true);

      const mergedWithoutDocsProvider = buildValidAndroidManifestXml({
        omitBlockedRemovals: true,
        includeShareActivity: true,
        includeDocumentsProvider: false,
      });
      expect(
        validatePrebuiltAndroidManifestXml(mergedWithoutDocsProvider, {
          variant: 'production',
          isMergedManifest: true,
        }).some((e) => e.includes('OutpostDocumentsProvider')),
      ).toBe(true);

      const mergedWithBanned = buildValidAndroidManifestXml({
        omitBlockedRemovals: true,
        includeShareActivity: true,
        includeDocumentsProvider: true,
        extraPermissions: ['<uses-permission android:name="android.permission.CALL_PHONE" />'],
      });
      const errors = validatePrebuiltAndroidManifestXml(mergedWithBanned, {
        variant: 'production',
        isMergedManifest: true,
      });
      expect(errors.some((e) => e.includes('CALL_PHONE'))).toBe(true);
    });

    it('validates outpost-documents-provider AndroidManifest.xml (authority, MANAGE_DOCUMENTS, DOCUMENTS_PROVIDER, exported, grantUriPermissions, zero permissions) (#1245)', () => {
      const realDocsManifest = fs.readFileSync(
        path.join(
          MOBILE_ROOT,
          'modules',
          'outpost-documents-provider',
          'android',
          'src',
          'main',
          'AndroidManifest.xml',
        ),
        'utf8',
      );
      expect(validateAndroidDocumentsProviderModuleManifestXml(realDocsManifest)).toEqual([]);

      const wrongAuthority = realDocsManifest.replace(
        '${applicationId}.documents',
        'com.example.wrong',
      );
      expect(
        validateAndroidDocumentsProviderModuleManifestXml(wrongAuthority).some((e) =>
          e.includes('authorities'),
        ),
      ).toBe(true);

      const notExported = realDocsManifest.replace(
        'android:exported="true"',
        'android:exported="false"',
      );
      expect(
        validateAndroidDocumentsProviderModuleManifestXml(notExported).some((e) =>
          e.includes('exported'),
        ),
      ).toBe(true);

      const noGrantUri = realDocsManifest.replace(
        'android:grantUriPermissions="true"',
        'android:grantUriPermissions="false"',
      );
      expect(
        validateAndroidDocumentsProviderModuleManifestXml(noGrantUri).some((e) =>
          e.includes('grantUriPermissions'),
        ),
      ).toBe(true);

      const wrongPermission = realDocsManifest.replace(
        'android.permission.MANAGE_DOCUMENTS',
        'android.permission.INTERNET',
      );
      expect(
        validateAndroidDocumentsProviderModuleManifestXml(wrongPermission).some((e) =>
          e.includes('MANAGE_DOCUMENTS'),
        ),
      ).toBe(true);

      const missingAction = realDocsManifest.replace(
        'android.content.action.DOCUMENTS_PROVIDER',
        'android.intent.action.VIEW',
      );
      expect(
        validateAndroidDocumentsProviderModuleManifestXml(missingAction).some((e) =>
          e.includes('DOCUMENTS_PROVIDER'),
        ),
      ).toBe(true);

      const withBannedPerm = realDocsManifest.replace(
        '<application>',
        '<uses-permission android:name="android.permission.MANAGE_EXTERNAL_STORAGE" />\n  <application>',
      );
      expect(
        validateAndroidDocumentsProviderModuleManifestXml(withBannedPerm).some((e) =>
          e.includes('MANAGE_EXTERNAL_STORAGE'),
        ),
      ).toBe(true);
    });

    it('validates outpost-share AndroidManifest.xml (OutpostShareActivity exported, ACTION_SEND/ACTION_SEND_MULTIPLE, zero banned permissions) (#1243)', () => {
      const realShareManifest = fs.readFileSync(
        path.join(
          MOBILE_ROOT,
          'modules',
          'outpost-share',
          'android',
          'src',
          'main',
          'AndroidManifest.xml',
        ),
        'utf8',
      );
      expect(validateAndroidShareModuleManifestXml(realShareManifest)).toEqual([]);

      const notExported = realShareManifest.replace(
        'android:exported="true"',
        'android:exported="false"',
      );
      expect(
        validateAndroidShareModuleManifestXml(notExported).some((e) => e.includes('exported')),
      ).toBe(true);

      const missingMultiple = realShareManifest.replace(
        'android.intent.action.SEND_MULTIPLE',
        'android.intent.action.VIEW',
      );
      expect(
        validateAndroidShareModuleManifestXml(missingMultiple).some((e) =>
          e.includes('SEND_MULTIPLE'),
        ),
      ).toBe(true);

      const withBannedPerm = realShareManifest.replace(
        '<application>',
        '<uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" />\n  <application>',
      );
      expect(
        validateAndroidShareModuleManifestXml(withBannedPerm).some((e) =>
          e.includes('READ_EXTERNAL_STORAGE'),
        ),
      ).toBe(true);
    });
  });

  describe('iOS Info.plist and entitlements validation', () => {
    it('passes valid prebuilt production iOS main app + NSE + Share Extension plists and entitlements', () => {
      const errors = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        extensions: buildValidShareExtensionsMap(),
        identity: prodIdentityWithTeam,
        requireTeamId: true,
        expectNotificationFiltering: false,
        pbxprojContents: 'DEVELOPMENT_TEAM = AB12CD34EF;',
      });
      expect(errors).toEqual([]);
    });

    it('rejects missing OutpostOAuthScheme or NSFaceIDUsageDescription on OutpostShareExtension', () => {
      const missingShareFields = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        extensions: {
          shareExtension: {
            infoPlistXml: buildValidShareInfoPlistXml({
              oauthScheme: null,
              faceIdUsageDescription: null,
            }),
            entitlementsXml: buildValidNseEntitlementsXml({ includeFiltering: false }),
          },
        },
        identity: prodIdentityWithTeam,
      });
      expect(missingShareFields.some((e) => e.includes('OutpostOAuthScheme'))).toBe(true);
      expect(missingShareFields.some((e) => e.includes('NSFaceIDUsageDescription'))).toBe(true);
    });

    it('enforces OUTPOST_REQUIRE_TEAM_ID=1 against identity and project.pbxproj', () => {
      const missingTeam = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityNoTeam,
        requireTeamId: true,
      });
      expect(missingTeam.some((e) => e.includes('Team ID'))).toBe(true);

      const missingInPbxproj = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
        requireTeamId: true,
        pbxprojContents: 'DEVELOPMENT_TEAM = "";',
      });
      expect(missingInPbxproj.some((e) => e.includes('DEVELOPMENT_TEAM'))).toBe(true);

      const nseMissingTeamInPbxproj = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
        requireTeamId: true,
        pbxprojContents: `
          buildSettings = {
            DEVELOPMENT_TEAM = AB12CD34EF;
            PRODUCT_BUNDLE_IDENTIFIER = "com.tumbleweedlabs.outpost";
          };
          buildSettings = {
            PRODUCT_BUNDLE_IDENTIFIER = "com.tumbleweedlabs.outpost.notification-service";
          };
        `,
      });
      expect(nseMissingTeamInPbxproj.some((e) => e.includes('NSE target'))).toBe(true);

      const rootMissingPbxproj = makeTempDir('outpost-prebuilt-ios-nopbx-');
      const { iosDir: iosDirNoPbx } = writeValidPrebuiltDirs(rootMissingPbxproj);
      const missingPbxErrors = validatePrebuiltIosDir({
        iosDir: iosDirNoPbx,
        identity: prodIdentityWithTeam,
        requireTeamId: true,
      });
      expect(missingPbxErrors.some((e) => e.includes('project.pbxproj'))).toBe(true);
    });

    it('enforces allowed UIBackgroundModes strictly', () => {
      const unexpectedMode = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({
          backgroundModes: [...IOS_ALLOWED_BACKGROUND_MODES, 'location'],
        }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
      });
      expect(unexpectedMode.some((e) => e.includes('location'))).toBe(true);

      const missingMode = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({
          backgroundModes: ['processing', 'audio', 'remote-notification'],
        }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
      });
      expect(missingMode.some((e) => e.includes('"fetch"'))).toBe(true);

      const missingBgTaskIds = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({
          bgTaskIdentifiers: ['com.expo.modules.backgroundtask.processing'],
        }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
      });
      expect(
        missingBgTaskIds.some((e) => e.includes('com.tumbleweedlabs.outpost.background.refresh')),
      ).toBe(true);
      expect(
        missingBgTaskIds.some((e) =>
          e.includes('com.tumbleweedlabs.outpost.background.processing'),
        ),
      ).toBe(true);
      expect(
        missingBgTaskIds.some((e) => e.includes('com.expo.modules.backgroundtask.processing')),
      ).toBe(true);
    });

    it('enforces a contextual NSFaceIDUsageDescription on prebuilt iOS main Info.plist (#1239)', () => {
      const missingFaceId = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({ faceIdUsageDescription: null }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
      });
      expect(missingFaceId.some((e) => e.includes('NSFaceIDUsageDescription'))).toBe(true);

      const genericFaceId = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({
          faceIdUsageDescription: 'Allow $(PRODUCT_NAME) to use Face ID',
        }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
      });
      expect(
        genericFaceId.some((e) => e.includes('NSFaceIDUsageDescription') && e.includes('App Lock')),
      ).toBe(true);
    });

    it('enforces App Group and Keychain Access Group parity between main app and NSE', () => {
      const appGroupDrift = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml({
          appGroups: ['group.com.tumbleweedlabs.outpost.dev'],
        }),
        identity: prodIdentityWithTeam,
      });
      expect(appGroupDrift.some((e) => e.includes('App Group'))).toBe(true);

      const keychainDrift = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml({
          keychainGroups: [
            '$(AppIdentifierPrefix)com.tumbleweedlabs.outpost',
            '$(AppIdentifierPrefix)com.tumbleweedlabs.extra',
          ],
        }),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity: prodIdentityWithTeam,
      });
      expect(keychainDrift.some((e) => e.includes('Keychain Access Group'))).toBe(true);
    });

    it('enforces optional iOS notification filtering entitlement flag in both directions', () => {
      const unexpectedFiltering = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml({ filteringEnabled: true }),
        nseEntitlementsXml: buildValidNseEntitlementsXml({ includeFiltering: true }),
        identity: prodIdentityWithTeam,
        expectNotificationFiltering: false,
      });
      expect(
        unexpectedFiltering.some((e) => e.includes(IOS_NOTIFICATION_FILTERING_ENTITLEMENT)),
      ).toBe(true);

      const missingFiltering = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml({ filteringEnabled: false }),
        nseEntitlementsXml: buildValidNseEntitlementsXml({ includeFiltering: false }),
        identity: prodIdentityWithTeam,
        expectNotificationFiltering: true,
      });
      expect(missingFiltering.some((e) => e.includes(IOS_NOTIFICATION_FILTERING_ENTITLEMENT))).toBe(
        true,
      );

      const validFiltering = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml(),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml({ filteringEnabled: true }),
        nseEntitlementsXml: buildValidNseEntitlementsXml({ includeFiltering: true }),
        extensions: buildValidShareExtensionsMap(),
        identity: prodIdentityWithTeam,
        expectNotificationFiltering: true,
      });
      expect(validFiltering).toEqual([]);
    });

    it('rejects test-only OutpostAuthRefreshHelper directory in production ios/', () => {
      const root = makeTempDir('outpost-prebuilt-ios-helper-');
      const { iosDir } = writeValidPrebuiltDirs(root, { teamId: 'AB12CD34EF' });
      fs.mkdirSync(path.join(iosDir, 'OutpostAuthRefreshHelper'), { recursive: true });

      const errors = validatePrebuiltIosDir({
        iosDir,
        identity: prodIdentityWithTeam,
        requireTeamId: true,
      });
      expect(errors.some((e) => e.includes('OutpostAuthRefreshHelper'))).toBe(true);
    });

    it('validates all enabled iOS extensions (NSE, Share Extension, File Provider) and rejects drift or invalid extension plists', () => {
      const allEnabledManifest = JSON.parse(JSON.stringify(manifestWithoutTeam)) as typeof manifest;
      const prodTargets = allEnabledManifest.variants.production.ios.targets as Record<
        string,
        { enabled: boolean }
      >;
      prodTargets.shareExtension!.enabled = true;
      prodTargets.fileProviderExtension!.enabled = true;
      const allEnabledIdentity = resolveIdentity(allEnabledManifest, 'production', {
        APPLE_TEAM_ID: 'AB12CD34EF',
      });

      const root = makeTempDir('outpost-prebuilt-ios-multi-');
      const { iosDir } = writeValidPrebuiltDirs(root, {
        teamId: 'AB12CD34EF',
        omitShareExtension: true,
        omitFileProviderExtension: true,
      });

      // Missing Share and File Provider directories should fail.
      const missingDirs = validatePrebuiltIosDir({
        iosDir,
        identity: allEnabledIdentity,
        requireTeamId: true,
      });
      expect(missingDirs.some((e) => e.includes('OutpostShareExtension'))).toBe(true);
      expect(missingDirs.some((e) => e.includes('OutpostFileProvider'))).toBe(true);

      // Write valid Share Extension + File Provider plists and entitlements + pbxproj team IDs.
      fs.mkdirSync(path.join(iosDir, 'OutpostShareExtension'), { recursive: true });
      fs.writeFileSync(
        path.join(iosDir, 'OutpostShareExtension', 'Info.plist'),
        buildValidShareInfoPlistXml(),
      );
      fs.writeFileSync(
        path.join(iosDir, 'OutpostShareExtension', 'OutpostShareExtension.entitlements'),
        buildValidNseEntitlementsXml({ includeFiltering: false }),
      );
      fs.mkdirSync(path.join(iosDir, 'OutpostFileProvider'), { recursive: true });
      fs.writeFileSync(
        path.join(iosDir, 'OutpostFileProvider', 'Info.plist'),
        buildValidFileProviderInfoPlistXml(),
      );
      fs.writeFileSync(
        path.join(iosDir, 'OutpostFileProvider', 'OutpostFileProvider.entitlements'),
        buildValidNseEntitlementsXml({ includeFiltering: false }),
      );
      fs.writeFileSync(
        path.join(iosDir, 'Outpost.xcodeproj', 'project.pbxproj'),
        `
          buildSettings = { DEVELOPMENT_TEAM = AB12CD34EF; PRODUCT_BUNDLE_IDENTIFIER = "com.tumbleweedlabs.outpost"; };
          buildSettings = { DEVELOPMENT_TEAM = AB12CD34EF; PRODUCT_BUNDLE_IDENTIFIER = "com.tumbleweedlabs.outpost.notification-service"; };
          buildSettings = { DEVELOPMENT_TEAM = AB12CD34EF; PRODUCT_BUNDLE_IDENTIFIER = "com.tumbleweedlabs.outpost.share"; };
          buildSettings = { DEVELOPMENT_TEAM = AB12CD34EF; PRODUCT_BUNDLE_IDENTIFIER = "com.tumbleweedlabs.outpost.file-provider"; };
        `,
      );

      expect(
        validatePrebuiltIosDir({
          iosDir,
          identity: allEnabledIdentity,
          requireTeamId: true,
        }),
      ).toEqual([]);

      // Reject TRUEPREDICATE on Share Extension and missing NSExtensionFileProviderDocumentGroup on File Provider.
      fs.writeFileSync(
        path.join(iosDir, 'OutpostShareExtension', 'Info.plist'),
        buildValidShareInfoPlistXml({ activationRuleXml: '<string>TRUEPREDICATE</string>' }),
      );
      fs.writeFileSync(
        path.join(iosDir, 'OutpostFileProvider', 'Info.plist'),
        buildValidFileProviderInfoPlistXml({ documentGroup: null }),
      );
      const badExtErrors = validatePrebuiltIosDir({
        iosDir,
        identity: allEnabledIdentity,
        requireTeamId: true,
      });
      expect(badExtErrors.some((e) => e.includes('TRUEPREDICATE'))).toBe(true);
      expect(badExtErrors.some((e) => e.includes('NSExtensionFileProviderDocumentGroup'))).toBe(
        true,
      );

      // Reject mismatched (e.g. dev) NSExtensionFileProviderDocumentGroup in a production build.
      fs.writeFileSync(
        path.join(iosDir, 'OutpostFileProvider', 'Info.plist'),
        buildValidFileProviderInfoPlistXml({
          documentGroup: 'group.com.tumbleweedlabs.outpost.dev',
        }),
      );
      const wrongDocGroupErrors = validatePrebuiltIosDir({
        iosDir,
        identity: allEnabledIdentity,
        requireTeamId: true,
      });
      expect(
        wrongDocGroupErrors.some(
          (e) =>
            e.includes('NSExtensionFileProviderDocumentGroup') &&
            e.includes('group.com.tumbleweedlabs.outpost.dev'),
        ),
      ).toBe(true);

      // Reject missing ITSAppUsesNonExemptEncryption in main app Info.plist.
      const mainInfoPath = path.join(iosDir, 'Outpost', 'Info.plist');
      const mainWithoutCompliance = fs
        .readFileSync(mainInfoPath, 'utf8')
        .replace('  <key>ITSAppUsesNonExemptEncryption</key>\n  <false/>\n', '');
      fs.writeFileSync(mainInfoPath, mainWithoutCompliance);
      const missingComplianceErrors = validatePrebuiltIosDir({
        iosDir,
        identity: allEnabledIdentity,
        requireTeamId: true,
      });
      expect(missingComplianceErrors.some((e) => e.includes('ITSAppUsesNonExemptEncryption'))).toBe(
        true,
      );
    });

    it('reads committed iosNotificationFiltering and iosMailClient manifest flags when env vars are unset', () => {
      const root = makeTempDir('outpost-prebuilt-committed-flags-');
      const mobileRootTmp = path.join(root, 'mobile');
      fs.mkdirSync(mobileRootTmp, { recursive: true });
      const committedTrueManifest = JSON.parse(JSON.stringify(manifest)) as typeof manifest;
      (
        committedTrueManifest.entitlements as {
          iosNotificationFiltering: boolean;
          iosMailClient: boolean;
        }
      ).iosNotificationFiltering = true;
      (
        committedTrueManifest.entitlements as {
          iosNotificationFiltering: boolean;
          iosMailClient: boolean;
        }
      ).iosMailClient = true;
      fs.writeFileSync(
        path.join(mobileRootTmp, 'identity.manifest.json'),
        JSON.stringify(committedTrueManifest, null, 2),
      );

      const { iosDir } = writeValidPrebuiltDirs(root, {
        teamId: manifest.publisher.iosTeamId ?? '89YC3TME7T',
        includeFiltering: false,
      });

      // With NO env vars set, committed true flags must reject missing entitlements.
      const failedResult = checkPrebuiltManifests({
        mobileRoot: mobileRootTmp,
        iosDir,
        platform: 'ios',
        variant: 'production',
        requireTeamId: true,
        env: {},
      });
      expect(failedResult.ok).toBe(false);
      expect(
        failedResult.errors.some((e) => e.includes(IOS_NOTIFICATION_FILTERING_ENTITLEMENT)),
      ).toBe(true);
      expect(failedResult.errors.some((e) => e.includes(IOS_MAIL_CLIENT_ENTITLEMENT))).toBe(true);

      // Explicit env=0 overrides committed true flags for local dry runs.
      const overriddenResult = checkPrebuiltManifests({
        mobileRoot: mobileRootTmp,
        iosDir,
        platform: 'ios',
        variant: 'production',
        requireTeamId: true,
        env: {
          OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING: '0',
          OUTPOST_ENABLE_IOS_MAIL_CLIENT: '0',
        },
      });
      expect(overriddenResult).toEqual({ ok: true, errors: [] });

      // Writing both entitlements and mailto scheme passes with empty env (committed true honored).
      fs.writeFileSync(
        path.join(iosDir, 'Outpost', 'Info.plist'),
        buildValidMainInfoPlistXml({ includeMailto: true }),
      );
      fs.writeFileSync(
        path.join(iosDir, 'Outpost', 'Outpost.entitlements'),
        buildValidMainEntitlementsXml({ includeMailClient: true }),
      );
      fs.writeFileSync(
        path.join(iosDir, 'OutpostNotificationService', 'Info.plist'),
        buildValidNseInfoPlistXml({ filteringEnabled: true }),
      );
      fs.writeFileSync(
        path.join(iosDir, 'OutpostNotificationService', 'OutpostNotificationService.entitlements'),
        buildValidNseEntitlementsXml({ includeFiltering: true }),
      );

      const passedResult = checkPrebuiltManifests({
        mobileRoot: mobileRootTmp,
        iosDir,
        platform: 'ios',
        variant: 'production',
        requireTeamId: true,
        env: {},
      });
      expect(passedResult).toEqual({ ok: true, errors: [] });
    });
  });

  describe('CLI & end-to-end checkPrebuiltManifests', () => {
    it('passes and fails cleanly via CLI for iOS and Android prebuilt directories', () => {
      const configuredTeamId = manifest.publisher.iosTeamId ?? 'AB12CD34EF';
      const root = makeTempDir('outpost-prebuilt-cli-');
      const { iosDir, androidDir } = writeValidPrebuiltDirs(root, {
        teamId: configuredTeamId,
        includeGoogleServices: true,
      });

      const direct = checkPrebuiltManifests({
        mobileRoot: MOBILE_ROOT,
        iosDir,
        androidDir,
        platform: 'all',
        variant: 'production',
        requireTeamId: true,
        requireGoogleServices: true,
        env: { APPLE_TEAM_ID: configuredTeamId },
      });
      expect(direct).toEqual({ ok: true, errors: [] });

      const cliOk = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'all',
          '--variant',
          'production',
          '--ios-dir',
          iosDir,
          '--android-dir',
          androidDir,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            APPLE_TEAM_ID: configuredTeamId,
            OUTPOST_REQUIRE_TEAM_ID: '1',
            OUTPOST_REQUIRE_GOOGLE_SERVICES: '1',
          },
        },
      );
      expect(cliOk.status).toBe(0);
      expect(cliOk.stdout).toContain('prebuilt native manifest check passed');

      const cliMismatchTeam = spawnSync(
        process.execPath,
        [SCRIPT_PATH, '--platform', 'ios', '--variant', 'production', '--ios-dir', iosDir],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            APPLE_TEAM_ID: 'ZZZZZZZZZZ',
            OUTPOST_REQUIRE_TEAM_ID: '1',
          },
        },
      );
      expect(cliMismatchTeam.status).toBe(1);
      expect(cliMismatchTeam.stderr).toContain('Team ID');

      const cliMissingFlagValue = spawnSync(process.execPath, [SCRIPT_PATH, '--platform'], {
        encoding: 'utf8',
      });
      expect(cliMissingFlagValue.status).toBe(2);
      expect(cliMissingFlagValue.stderr).toContain('Missing value for --platform');
    });

    it('rejects Android prebuilt manifests missing ACTION_SENDTO or ACTION_VIEW mailto: intent filters (#1238)', () => {
      const missingSendto = validatePrebuiltAndroidManifestXml(
        buildValidAndroidManifestXml({ omitMailtoSendto: true }),
        { variant: 'production' },
      );
      expect(
        missingSendto.some(
          (e) => e.includes('android.intent.action.SENDTO') && e.includes('mailto'),
        ),
      ).toBe(true);

      const missingView = validatePrebuiltAndroidManifestXml(
        buildValidAndroidManifestXml({ omitMailtoView: true }),
        { variant: 'production' },
      );
      expect(
        missingView.some((e) => e.includes('android.intent.action.VIEW') && e.includes('mailto')),
      ).toBe(true);
    });

    it('rejects Android prebuilt manifests missing .ics/.vcf MIME or webcal:// intent filters (#1240)', () => {
      for (const mime of ['text/calendar', 'text/vcard', 'text/x-vcard']) {
        const errs = validatePrebuiltAndroidManifestXml(
          buildValidAndroidManifestXml({ omitImportMime: mime }),
          { variant: 'production' },
        );
        expect(errs.some((e) => e.includes(mime))).toBe(true);
      }

      for (const scheme of ['webcal', 'webcals']) {
        const errs = validatePrebuiltAndroidManifestXml(
          buildValidAndroidManifestXml({ omitWebcalScheme: scheme }),
          { variant: 'production' },
        );
        expect(errs.some((e) => e.includes(`${scheme}://`))).toBe(true);
      }
    });

    it('rejects iOS prebuilt Info.plist missing CFBundleDocumentTypes, wrong LSHandlerRank, or LSSupportsOpeningDocumentsInPlace=true (#1240)', () => {
      const identity = resolveIdentity(loadIdentityManifest(), 'production', {});

      const missingDocs = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({ omitDocumentTypes: true }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity,
      });
      expect(missingDocs.some((e) => e.includes('public.calendar-event'))).toBe(true);
      expect(missingDocs.some((e) => e.includes('com.apple.ical.ics'))).toBe(true);
      expect(missingDocs.some((e) => e.includes('public.vcard'))).toBe(true);

      const wrongRank = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({ icsHandlerRank: 'Owner' }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity,
      });
      expect(wrongRank.some((e) => e.includes('LSHandlerRank') && e.includes('Alternate'))).toBe(
        true,
      );

      const inPlaceTrue = validatePrebuiltIosPlistAndEntitlements({
        mainInfoPlistXml: buildValidMainInfoPlistXml({ supportsOpeningDocumentsInPlace: true }),
        mainEntitlementsXml: buildValidMainEntitlementsXml(),
        nseInfoPlistXml: buildValidNseInfoPlistXml(),
        nseEntitlementsXml: buildValidNseEntitlementsXml(),
        identity,
      });
      expect(inPlaceTrue.some((e) => e.includes('LSSupportsOpeningDocumentsInPlace'))).toBe(true);
    });
  });

  describe('embedded app.config validation & release-script APP_VARIANT export (#1461)', () => {
    function buildValidEmbeddedAppConfig(
      variant: 'production' | 'development',
      options?: { dogfoodOta?: boolean; gitSha?: string },
    ) {
      const dogfoodOta = Boolean(options?.dogfoodOta);
      const identity = resolveIdentity(manifest, variant, {});
      const channel =
        variant === 'development' ? 'development' : dogfoodOta ? 'dogfood' : 'release';
      return {
        name: identity.displayName,
        slug: 'outpost',
        scheme: identity.oauth.scheme,
        ios: {
          bundleIdentifier: identity.ios.bundleIdentifier,
        },
        android: {
          package: identity.android.applicationId,
        },
        updates: dogfoodOta
          ? {
              enabled: true,
              url: 'https://updates.outpost.tumbleweedlabs.com/api/manifest',
              checkAutomatically: 'ON_ERROR_RECOVERY',
              fallbackToCacheTimeout: 0,
            }
          : {
              enabled: false,
              checkAutomatically: 'NEVER',
            },
        ...(dogfoodOta ? { runtimeVersion: { policy: 'fingerprint' } } : {}),
        extra: {
          outpostIdentity: identity,
          outpostBuild: {
            ...(dogfoodOta || options?.gitSha
              ? { gitSha: options?.gitSha ?? SAMPLE_DOGFOOD_GIT_SHA }
              : {}),
            channel,
            dogfoodOtaEnabled: dogfoodOta,
          },
        },
      };
    }

    it('accepts valid embedded app.config for iOS and Android in production and development', () => {
      for (const variant of ['production', 'development'] as const) {
        const identity = resolveIdentity(manifest, variant, {});
        const raw = JSON.stringify(buildValidEmbeddedAppConfig(variant));

        expect(
          validateEmbeddedAppConfig(raw, {
            identity,
            platform: 'ios',
            hostAppId: identity.ios.bundleIdentifier,
            hostIdentityVariant: variant,
          }),
        ).toEqual([]);

        expect(
          validateEmbeddedAppConfig(raw, {
            identity,
            platform: 'android',
            hostAppId: identity.android.applicationId,
          }),
        ).toEqual([]);
      }
    });

    it('rejects dev-in-prod cross-variant embedded app.config on both iOS and Android', () => {
      const prodIdentity = resolveIdentity(manifest, 'production', {});
      const devEmbeddedRaw = JSON.stringify(buildValidEmbeddedAppConfig('development'));

      const iosErrors = validateEmbeddedAppConfig(devEmbeddedRaw, {
        identity: prodIdentity,
        platform: 'ios',
        hostAppId: prodIdentity.ios.bundleIdentifier,
        hostIdentityVariant: 'production',
      });
      expect(iosErrors.some((e) => e.includes('variant'))).toBe(true);
      expect(iosErrors.some((e) => e.includes('ios.bundleIdentifier'))).toBe(true);
      expect(iosErrors.some((e) => e.includes('ios.appGroup'))).toBe(true);
      expect(iosErrors.some((e) => e.includes('android.applicationId'))).toBe(true);
      expect(iosErrors.some((e) => e.includes('oauth.scheme'))).toBe(true);
      expect(iosErrors.some((e) => e.includes('oauth.redirectUri'))).toBe(true);

      const androidErrors = validateEmbeddedAppConfig(devEmbeddedRaw, {
        identity: prodIdentity,
        platform: 'android',
        hostAppId: prodIdentity.android.applicationId,
      });
      expect(androidErrors.some((e) => e.includes('variant'))).toBe(true);
      expect(androidErrors.some((e) => e.includes('android.applicationId'))).toBe(true);
      expect(androidErrors.some((e) => e.includes('oauth.redirectUri'))).toBe(true);
    });

    it('rejects host native app ID or host identity variant mismatches', () => {
      const prodIdentity = resolveIdentity(manifest, 'production', {});
      const prodEmbeddedRaw = JSON.stringify(buildValidEmbeddedAppConfig('production'));

      const iosHostMismatch = validateEmbeddedAppConfig(prodEmbeddedRaw, {
        identity: prodIdentity,
        platform: 'ios',
        hostAppId: 'com.tumbleweedlabs.outpost.dev',
        hostIdentityVariant: 'development',
      });
      expect(iosHostMismatch.some((e) => e.includes('host'))).toBe(true);
      expect(iosHostMismatch.some((e) => e.includes('OutpostIdentityVariant'))).toBe(true);

      const androidHostMismatch = validateEmbeddedAppConfig(prodEmbeddedRaw, {
        identity: prodIdentity,
        platform: 'android',
        hostAppId: 'com.tumbleweedlabs.outpost.dev',
      });
      expect(androidHostMismatch.some((e) => e.includes('host'))).toBe(true);
    });

    it('rejects missing, unreadable, malformed, ambiguous, or incomplete embedded app.config fixtures for both iOS and Android via validator and CLI', () => {
      const prodIdentity = resolveIdentity(manifest, 'production', {});
      const tmp = makeTempDir('outpost-embedded-cfg-');

      for (const platform of ['ios', 'android'] as const) {
        const hostAppId =
          platform === 'ios'
            ? prodIdentity.ios.bundleIdentifier
            : prodIdentity.android.applicationId;

        const missingErrors = validateEmbeddedAppConfigFile({
          embeddedConfigPath: path.join(tmp, `missing-${platform}`, 'app.config'),
          identity: prodIdentity,
          platform,
          hostAppId,
        });
        expect(missingErrors.some((e) => /not found|missing/i.test(e))).toBe(true);

        // Unreadable (directory where a regular file is expected)
        const dirPath = path.join(tmp, `dir-${platform}`);
        fs.mkdirSync(dirPath, { recursive: true });
        const unreadableErrors = validateEmbeddedAppConfigFile({
          embeddedConfigPath: dirPath,
          identity: prodIdentity,
          platform,
          hostAppId,
        });
        expect(unreadableErrors.some((e) => /regular file|read/i.test(e))).toBe(true);

        const malformedPath = path.join(tmp, `malformed-${platform}.config`);
        fs.writeFileSync(malformedPath, '{not-valid-json');
        const malformedErrors = validateEmbeddedAppConfigFile({
          embeddedConfigPath: malformedPath,
          identity: prodIdentity,
          platform,
          hostAppId,
        });
        expect(malformedErrors.some((e) => /parse|malformed|json/i.test(e))).toBe(true);

        const incompletePath = path.join(tmp, `incomplete-${platform}.config`);
        fs.writeFileSync(incompletePath, JSON.stringify({ name: 'Outpost', extra: {} }));
        const incompleteErrors = validateEmbeddedAppConfigFile({
          embeddedConfigPath: incompletePath,
          identity: prodIdentity,
          platform,
          hostAppId,
        });
        expect(incompleteErrors.some((e) => e.includes('outpostIdentity'))).toBe(true);
      }

      // iOS archived .app bundle layout: missing (0), valid (1), and ambiguous (2) EXConstants.bundle/app.config
      const emptyApp = path.join(tmp, 'Empty.app');
      fs.mkdirSync(emptyApp, { recursive: true });
      expect(
        validateIosArchivedAppBundle({
          appBundlePath: emptyApp,
          identity: prodIdentity,
          hostAppId: prodIdentity.ios.bundleIdentifier,
          hostIdentityVariant: 'production',
        }).some((e) => /missing/i.test(e)),
      ).toBe(true);

      const validApp = path.join(tmp, 'Outpost.app');
      const primaryBundle = path.join(validApp, 'EXConstants.bundle');
      fs.mkdirSync(primaryBundle, { recursive: true });
      fs.writeFileSync(
        path.join(primaryBundle, 'app.config'),
        JSON.stringify(buildValidEmbeddedAppConfig('production')),
      );
      fs.writeFileSync(
        path.join(validApp, 'Info.plist'),
        buildValidMainInfoPlistXml({ variant: 'production' }),
      );
      fs.writeFileSync(
        path.join(validApp, 'Expo.plist'),
        buildValidIosExpoPlistXml({ dogfoodOta: false }),
      );
      const cliIosBundlePass = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'ios',
          '--variant',
          'production',
          '--ios-app-bundle',
          validApp,
          '--host-app-id',
          'com.tumbleweedlabs.outpost',
          '--host-variant',
          'production',
        ],
        { encoding: 'utf8' },
      );
      expect(cliIosBundlePass.status).toBe(0);

      // Add a second EXConstants.bundle/app.config -> ambiguous failure
      const dupBundle = path.join(
        validApp,
        'Frameworks',
        'EXConstants.framework',
        'EXConstants.bundle',
      );
      fs.mkdirSync(dupBundle, { recursive: true });
      fs.writeFileSync(
        path.join(dupBundle, 'app.config'),
        JSON.stringify(buildValidEmbeddedAppConfig('production')),
      );
      const cliIosBundleAmbiguous = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'ios',
          '--variant',
          'production',
          '--ios-app-bundle',
          validApp,
          '--host-app-id',
          'com.tumbleweedlabs.outpost',
          '--host-variant',
          'production',
        ],
        { encoding: 'utf8' },
      );
      expect(cliIosBundleAmbiguous.status).toBe(1);
      expect(cliIosBundleAmbiguous.stderr).toMatch(/ambiguous/i);

      // Android .aab entry layout: missing, ambiguous, and valid
      expect(
        validateAndroidAabEmbeddedConfigEntries({
          entries: ['base/manifest/AndroidManifest.xml'],
          identity: prodIdentity,
          hostAppId: prodIdentity.android.applicationId,
        }).some((e) => /missing/i.test(e)),
      ).toBe(true);

      expect(
        validateAndroidAabEmbeddedConfigEntries({
          entries: ['base/assets/app.config', 'feature/assets/app.config'],
          identity: prodIdentity,
          hostAppId: prodIdentity.android.applicationId,
        }).some((e) => /ambiguous/i.test(e)),
      ).toBe(true);

      const validPath = path.join(tmp, 'app.config');
      fs.writeFileSync(validPath, JSON.stringify(buildValidEmbeddedAppConfig('production')));
      expect(
        validateAndroidAabEmbeddedConfigEntries({
          entries: ['base/manifest/AndroidManifest.xml', 'base/assets/app.config'],
          embeddedConfigPath: validPath,
          identity: prodIdentity,
          hostAppId: prodIdentity.android.applicationId,
        }),
      ).toEqual([]);

      const devPath = path.join(tmp, 'dev-app.config');
      fs.writeFileSync(devPath, JSON.stringify(buildValidEmbeddedAppConfig('development')));
      const cliFail = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'android',
          '--variant',
          'production',
          '--embedded-config',
          devPath,
          '--host-app-id',
          'com.tumbleweedlabs.outpost',
        ],
        { encoding: 'utf8' },
      );
      expect(cliFail.status).toBe(1);
      expect(cliFail.stderr).toContain('com.tumbleweedlabs.outpost.dev');
    });

    it('exports APP_VARIANT=production by default to child processes and honors explicit overrides in release scripts', () => {
      const tmp = makeTempDir('outpost-release-env-');
      const shimBin = path.join(tmp, 'bin');
      fs.mkdirSync(shimBin, { recursive: true });
      const logFile = path.join(tmp, 'child-env.log');
      const nodeShim = path.join(shimBin, 'node');
      fs.writeFileSync(
        nodeShim,
        `#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == *compute-build-number.mjs ]]; then
    printf 'APP_VARIANT=%s\\n' "\${APP_VARIANT-<unset>}" > ${JSON.stringify(logFile)}
    exit 99
  fi
done
exec ${JSON.stringify(process.execPath)} "$@"
`,
        { mode: 0o755 },
      );

      const runChildVariantCheck = (
        scriptName: 'release-ios.sh' | 'release-android.sh',
        envOverride?: string,
      ) => {
        if (fs.existsSync(logFile)) {
          fs.unlinkSync(logFile);
        }
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          PATH: `${shimBin}:${process.env.PATH ?? ''}`,
        };
        if (envOverride === undefined) {
          delete env.APP_VARIANT;
        } else {
          env.APP_VARIANT = envOverride;
        }
        const res = spawnSync(
          'bash',
          [path.join(MOBILE_ROOT, 'scripts', scriptName), '--preflight-only', '--skip-prebuild'],
          { encoding: 'utf8', env },
        );
        expect(res.status).toBe(99);
        expect(fs.existsSync(logFile)).toBe(true);
        return fs.readFileSync(logFile, 'utf8').trim();
      };

      expect(runChildVariantCheck('release-android.sh')).toBe('APP_VARIANT=production');
      expect(runChildVariantCheck('release-android.sh', 'development')).toBe(
        'APP_VARIANT=development',
      );

      const iosScript = fs.readFileSync(
        path.join(MOBILE_ROOT, 'scripts', 'release-ios.sh'),
        'utf8',
      );
      const iosScriptCode = iosScript
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('#'))
        .join('\n');
      const exportMatch = iosScriptCode.match(/^export APP_VARIANT=.*$/m);
      expect(exportMatch).not.toBeNull();
      const exportIdx = exportMatch!.index!;
      expect(exportIdx).toBeLessThan(iosScriptCode.indexOf('compute-build-number.mjs'));
      expect(exportIdx).toBeLessThan(iosScriptCode.indexOf('expo prebuild'));
      expect(exportIdx).toBeLessThan(iosScriptCode.indexOf('pod install'));
      expect(exportIdx).toBeLessThan(iosScriptCode.indexOf('xcodebuild archive'));

      if (process.platform === 'darwin') {
        expect(runChildVariantCheck('release-ios.sh')).toBe('APP_VARIANT=production');
        expect(runChildVariantCheck('release-ios.sh', 'development')).toBe(
          'APP_VARIANT=development',
        );
      } else {
        const defaultEnv: NodeJS.ProcessEnv = { ...process.env, PATH: process.env.PATH ?? '' };
        delete defaultEnv.APP_VARIANT;
        const defaultRun = spawnSync(
          'bash',
          ['-c', `${exportMatch![0]}; env | grep '^APP_VARIANT='`],
          { encoding: 'utf8', env: defaultEnv },
        );
        expect(defaultRun.status).toBe(0);
        expect(defaultRun.stdout.trim()).toBe('APP_VARIANT=production');

        const overrideRun = spawnSync(
          'bash',
          ['-c', `${exportMatch![0]}; env | grep '^APP_VARIANT='`],
          { encoding: 'utf8', env: { ...defaultEnv, APP_VARIANT: 'development' } },
        );
        expect(overrideRun.status).toBe(0);
        expect(overrideRun.stdout.trim()).toBe('APP_VARIANT=development');
      }
    });
  });

  describe('native OTA code-signing, provenance, archived public config, and EXUpdatesRuntimeVersion parity (#1557)', () => {
    function generateProdStyleCertPem(tmpDir: string): string {
      const keyPath = path.join(tmpDir, 'prod-key.pem');
      const certPath = path.join(tmpDir, 'prod-cert.pem');
      const extPath = path.join(tmpDir, 'prod-ext.cnf');
      fs.writeFileSync(
        extPath,
        [
          '[req]',
          'distinguished_name = dn',
          'x509_extensions = v3_ext',
          'prompt = no',
          '[dn]',
          'CN = Outpost Mobile OTA Signing',
          '[v3_ext]',
          'basicConstraints = critical, CA:FALSE',
          'keyUsage = critical, digitalSignature',
          'extendedKeyUsage = critical, codeSigning',
        ].join('\n'),
      );
      const res = spawnSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          keyPath,
          '-out',
          certPath,
          '-days',
          '30',
          '-config',
          extPath,
        ],
        { encoding: 'utf8' },
      );
      if (res.status !== 0) {
        throw new Error(`openssl failed: ${res.stderr}`);
      }
      return fs.readFileSync(certPath, 'utf8');
    }

    it('validates iOS Expo.plist for default production, development, and dogfood production, rejecting OTA leakage and test certs without opt-in', () => {
      // Non-dogfood production and development pass cleanly with updates disabled
      expect(
        validateIosExpoPlistXml(buildValidIosExpoPlistXml({ dogfoodOta: false }), {
          variant: 'production',
          dogfoodOtaEnabled: false,
        }),
      ).toEqual([]);
      expect(
        validateIosExpoPlistXml(buildValidIosExpoPlistXml({ dogfoodOta: false }), {
          variant: 'development',
          dogfoodOtaEnabled: false,
        }),
      ).toEqual([]);

      // OTA leakage into non-dogfood build fails hard
      const leakedNonDogfood = validateIosExpoPlistXml(
        buildValidIosExpoPlistXml({
          dogfoodOta: false,
          enabled: true,
          url: 'https://updates.outpost.tumbleweedlabs.com/api/manifest',
          certificatePem: TEST_CERT_PEM,
          codeSigningMetadata: { keyid: 'main', alg: 'rsa-v1_5-sha256' },
          runtimeVersion: 'file:fingerprint',
        }),
        { variant: 'production', dogfoodOtaEnabled: false },
      );
      expect(leakedNonDogfood.some((e) => e.includes('EXUpdatesEnabled'))).toBe(true);
      expect(leakedNonDogfood.some((e) => e.includes('EXUpdatesURL'))).toBe(true);
      expect(leakedNonDogfood.some((e) => e.includes('EXUpdatesCodeSigningCertificate'))).toBe(
        true,
      );
      expect(leakedNonDogfood.some((e) => e.includes('EXUpdatesCodeSigningMetadata'))).toBe(true);
      expect(leakedNonDogfood.some((e) => e.includes('EXUpdatesRuntimeVersion'))).toBe(true);

      // Test certificate is rejected on dogfood production unless allowTestOtaConfig=true
      const testCertRejected = validateIosExpoPlistXml(
        buildValidIosExpoPlistXml({ dogfoodOta: true, certificatePem: TEST_CERT_PEM }),
        { variant: 'production', dogfoodOtaEnabled: true, allowTestOtaConfig: false },
      );
      expect(testCertRejected.some((e) => /test code-signing certificate/i.test(e))).toBe(true);

      // With allowTestOtaConfig=true, test cert passes
      expect(
        validateIosExpoPlistXml(
          buildValidIosExpoPlistXml({ dogfoodOta: true, certificatePem: TEST_CERT_PEM }),
          { variant: 'production', dogfoodOtaEnabled: true, allowTestOtaConfig: true },
        ),
      ).toEqual([]);

      // Production-subject cert passes without allowTestOtaConfig
      const prodCertPem = generateProdStyleCertPem(makeTempDir('outpost-prod-cert-'));
      expect(
        validateIosExpoPlistXml(
          buildValidIosExpoPlistXml({ dogfoodOta: true, certificatePem: prodCertPem }),
          {
            variant: 'production',
            dogfoodOtaEnabled: true,
            allowTestOtaConfig: false,
            expectedCertificatePem: prodCertPem,
          },
        ),
      ).toEqual([]);

      // Missing cert, wrong metadata, wrong checkOnLaunch, HTTP URL all fail hard
      const brokenDogfood = validateIosExpoPlistXml(
        buildValidIosExpoPlistXml({
          dogfoodOta: true,
          url: 'http://updates.outpost.tumbleweedlabs.com/api/manifest',
          checkOnLaunch: 'ALWAYS',
          launchWaitMs: 5000,
          certificatePem: null,
          codeSigningMetadata: { keyid: 'wrong', alg: 'sha1' },
          runtimeVersion: null,
        }),
        { variant: 'production', dogfoodOtaEnabled: true, allowTestOtaConfig: true },
      );
      expect(brokenDogfood.some((e) => e.includes('EXUpdatesURL'))).toBe(true);
      expect(brokenDogfood.some((e) => e.includes('EXUpdatesCheckOnLaunch'))).toBe(true);
      expect(brokenDogfood.some((e) => e.includes('EXUpdatesLaunchWaitMs'))).toBe(true);
      expect(brokenDogfood.some((e) => e.includes('EXUpdatesCodeSigningCertificate'))).toBe(true);
      expect(brokenDogfood.some((e) => e.includes('EXUpdatesCodeSigningMetadata'))).toBe(true);
      expect(brokenDogfood.some((e) => e.includes('EXUpdatesRuntimeVersion'))).toBe(true);
    });

    it('verifies archived iOS .app bundles across Expo.plist, Info.plist provenance, stripped public app.config, and EXUpdatesRuntimeVersion fingerprint parity', () => {
      const tmp = makeTempDir('outpost-ios-archive-ota-');
      const prodCertPem = generateProdStyleCertPem(tmp);
      const prodIdentity = resolveIdentity(manifest, 'production', {});

      const dogfoodApp = path.join(tmp, 'Outpost.app');
      fs.mkdirSync(path.join(dogfoodApp, 'EXConstants.bundle'), { recursive: true });
      fs.mkdirSync(path.join(dogfoodApp, 'EXUpdates.bundle'), { recursive: true });

      // Public app.config has codeSigningCertificate/Metadata stripped by Expo (isPublicConfig: true)
      fs.writeFileSync(
        path.join(dogfoodApp, 'EXConstants.bundle', 'app.config'),
        JSON.stringify({
          name: prodIdentity.displayName,
          slug: 'outpost',
          scheme: prodIdentity.oauth.scheme,
          ios: { bundleIdentifier: prodIdentity.ios.bundleIdentifier },
          android: { package: prodIdentity.android.applicationId },
          updates: {
            enabled: true,
            url: 'https://updates.outpost.tumbleweedlabs.com/api/manifest',
            checkAutomatically: 'ON_ERROR_RECOVERY',
            fallbackToCacheTimeout: 0,
          },
          runtimeVersion: { policy: 'fingerprint' },
          extra: {
            outpostIdentity: prodIdentity,
            outpostBuild: {
              gitSha: SAMPLE_DOGFOOD_GIT_SHA,
              channel: 'dogfood',
              dogfoodOtaEnabled: true,
            },
          },
        }),
      );
      fs.writeFileSync(
        path.join(dogfoodApp, 'Info.plist'),
        buildValidMainInfoPlistXml({
          variant: 'production',
          dogfoodOta: true,
          nativeGitSha: SAMPLE_DOGFOOD_GIT_SHA,
        }),
      );
      fs.writeFileSync(
        path.join(dogfoodApp, 'Expo.plist'),
        buildValidIosExpoPlistXml({
          dogfoodOta: true,
          certificatePem: prodCertPem,
          runtimeVersion: 'file:fingerprint',
        }),
      );
      fs.writeFileSync(
        path.join(dogfoodApp, 'EXUpdates.bundle', 'fingerprint'),
        `${SAMPLE_RUNTIME_FINGERPRINT}\n`,
      );

      // Extract archived runtimeVersion
      const extracted = extractIosArchivedRuntimeVersion({ appBundlePath: dogfoodApp });
      expect(extracted).toEqual({
        runtimeVersion: SAMPLE_RUNTIME_FINGERPRINT,
        source: 'fingerprint-file',
        errors: [],
      });

      // Exact parity passes
      expect(
        validateIosArchivedAppBundle({
          appBundlePath: dogfoodApp,
          identity: prodIdentity,
          hostAppId: prodIdentity.ios.bundleIdentifier,
          hostIdentityVariant: 'production',
          dogfoodOtaEnabled: true,
          expectedRuntimeVersion: SAMPLE_RUNTIME_FINGERPRINT,
          expectedGitSha: SAMPLE_DOGFOOD_GIT_SHA,
          expectedCertificatePem: prodCertPem,
        }),
      ).toEqual([]);

      // Mismatched expected fingerprint fails hard
      const wrongFpErrors = validateIosArchivedAppBundle({
        appBundlePath: dogfoodApp,
        identity: prodIdentity,
        hostAppId: prodIdentity.ios.bundleIdentifier,
        hostIdentityVariant: 'production',
        dogfoodOtaEnabled: true,
        expectedRuntimeVersion: '0000000000000000000000000000000000000000',
        expectedGitSha: SAMPLE_DOGFOOD_GIT_SHA,
      });
      expect(wrongFpErrors.some((e) => e.includes(SAMPLE_RUNTIME_FINGERPRINT))).toBe(true);
      expect(
        wrongFpErrors.some((e) => e.includes('0000000000000000000000000000000000000000')),
      ).toBe(true);

      // Test certificate inside dogfood archive fails without allowTestOtaConfig
      fs.writeFileSync(
        path.join(dogfoodApp, 'Expo.plist'),
        buildValidIosExpoPlistXml({
          dogfoodOta: true,
          certificatePem: TEST_CERT_PEM,
          runtimeVersion: 'file:fingerprint',
        }),
      );
      const testCertArchiveErrors = validateIosArchivedAppBundle({
        appBundlePath: dogfoodApp,
        identity: prodIdentity,
        hostAppId: prodIdentity.ios.bundleIdentifier,
        hostIdentityVariant: 'production',
        dogfoodOtaEnabled: true,
        allowTestOtaConfig: false,
        expectedRuntimeVersion: SAMPLE_RUNTIME_FINGERPRINT,
        expectedGitSha: SAMPLE_DOGFOOD_GIT_SHA,
      });
      expect(testCertArchiveErrors.some((e) => /test code-signing certificate/i.test(e))).toBe(
        true,
      );

      // CLI succeeds with --allow-test-ota-config + --expected-cert-path + matching --expected-runtime-version
      const cliPass = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'ios',
          '--variant',
          'production',
          '--ios-app-bundle',
          dogfoodApp,
          '--host-app-id',
          'com.tumbleweedlabs.outpost',
          '--host-variant',
          'production',
          '--dogfood-ota',
          '--allow-test-ota-config',
          '--expected-cert-path',
          TEST_CERT_PATH,
          '--expected-git-sha',
          SAMPLE_DOGFOOD_GIT_SHA,
          '--expected-runtime-version',
          SAMPLE_RUNTIME_FINGERPRINT,
        ],
        { encoding: 'utf8' },
      );
      expect(cliPass.status).toBe(0);

      // Omitting --expected-cert-path defaults to committed mobile/certs/certificate.pem,
      // which rejects a bundle embedded with the test fixture cert (m1).
      const cliDefaultProdCertMismatch = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'ios',
          '--variant',
          'production',
          '--ios-app-bundle',
          dogfoodApp,
          '--host-app-id',
          'com.tumbleweedlabs.outpost',
          '--host-variant',
          'production',
          '--dogfood-ota',
          '--allow-test-ota-config',
          '--expected-git-sha',
          SAMPLE_DOGFOOD_GIT_SHA,
          '--expected-runtime-version',
          SAMPLE_RUNTIME_FINGERPRINT,
        ],
        { encoding: 'utf8' },
      );
      expect(cliDefaultProdCertMismatch.status).toBe(1);
      expect(cliDefaultProdCertMismatch.stderr).toMatch(/does not match expected certificate PEM/);

      // Explicit nonexistent --expected-cert-path fails loudly instead of skipping cert verification.
      const cliMissingExpectedCert = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'ios',
          '--variant',
          'production',
          '--ios-app-bundle',
          dogfoodApp,
          '--host-app-id',
          'com.tumbleweedlabs.outpost',
          '--host-variant',
          'production',
          '--dogfood-ota',
          '--allow-test-ota-config',
          '--expected-cert-path',
          path.join(MOBILE_ROOT, 'certs', 'missing-certificate.pem'),
          '--expected-git-sha',
          SAMPLE_DOGFOOD_GIT_SHA,
          '--expected-runtime-version',
          SAMPLE_RUNTIME_FINGERPRINT,
        ],
        { encoding: 'utf8' },
      );
      expect(cliMissingExpectedCert.status).toBe(1);
      expect(cliMissingExpectedCert.stderr).toMatch(
        /certificate not found at .*missing-certificate\.pem/,
      );

      // Missing EXUpdates.bundle/fingerprint fails archive check
      fs.unlinkSync(path.join(dogfoodApp, 'EXUpdates.bundle', 'fingerprint'));
      const missingFpErrors = validateIosArchivedAppBundle({
        appBundlePath: dogfoodApp,
        identity: prodIdentity,
        hostAppId: prodIdentity.ios.bundleIdentifier,
        hostIdentityVariant: 'production',
        dogfoodOtaEnabled: true,
        allowTestOtaConfig: true,
        expectedRuntimeVersion: SAMPLE_RUNTIME_FINGERPRINT,
      });
      expect(missingFpErrors.some((e) => /EXUpdates\.bundle\/fingerprint/i.test(e))).toBe(true);
    });

    it('validates Android manifest, strings.xml, code-signing cert (multiline & XML-escaped), provenance, and .aab fingerprint parity', () => {
      const tmp = makeTempDir('outpost-android-ota-');
      const prodCertPem = generateProdStyleCertPem(tmp);
      const prodIdentity = resolveIdentity(manifest, 'production', {});

      // Parse strings.xml cleanly
      const dogfoodStrings = buildValidAndroidStringsXml({
        variant: 'production',
        dogfoodOta: true,
        gitSha: SAMPLE_DOGFOOD_GIT_SHA,
        runtimeVersion: 'file:fingerprint',
      });
      expect(parseAndroidStringsXml(dogfoodStrings)).toEqual({
        app_name: 'Outpost',
        outpost_build_channel: 'dogfood',
        outpost_native_git_sha: SAMPLE_DOGFOOD_GIT_SHA,
        expo_runtime_version: 'file:fingerprint',
      });
      expect(
        validateAndroidStringsXml(dogfoodStrings, {
          variant: 'production',
          dogfoodOtaEnabled: true,
          expectedGitSha: SAMPLE_DOGFOOD_GIT_SHA,
        }),
      ).toEqual([]);

      // Dogfood AndroidManifest.xml with XML-escaped &#10; PEM cert passes
      const dogfoodManifestXml = buildValidAndroidManifestXml({
        variant: 'production',
        dogfoodOta: true,
        codeSigningCertPem: prodCertPem,
        xmlEscapeCertNewlines: true,
      });
      expect(
        validatePrebuiltAndroidManifestXml(dogfoodManifestXml, {
          variant: 'production',
          dogfoodOtaEnabled: true,
          stringsXml: dogfoodStrings,
          expectedGitSha: SAMPLE_DOGFOOD_GIT_SHA,
          expectedCertificatePem: prodCertPem,
          fingerprintFileContents: SAMPLE_RUNTIME_FINGERPRINT,
          expectedRuntimeVersion: SAMPLE_RUNTIME_FINGERPRINT,
        }),
      ).toEqual([]);

      // Extract Android runtimeVersion via file:fingerprint + fingerprintFileContents
      expect(
        extractAndroidRuntimeVersion({
          manifestXml: dogfoodManifestXml,
          stringsXml: dogfoodStrings,
          fingerprintFileContents: `${SAMPLE_RUNTIME_FINGERPRINT}\n`,
        }),
      ).toEqual({
        runtimeVersion: SAMPLE_RUNTIME_FINGERPRINT,
        source: 'fingerprint-file',
        errors: [],
      });

      // Test cert rejected on Android dogfood without allowTestOtaConfig
      const androidTestCertXml = buildValidAndroidManifestXml({
        variant: 'production',
        dogfoodOta: true,
        codeSigningCertPem: TEST_CERT_PEM,
      });
      const androidTestCertErrs = validatePrebuiltAndroidManifestXml(androidTestCertXml, {
        variant: 'production',
        dogfoodOtaEnabled: true,
        allowTestOtaConfig: false,
        stringsXml: dogfoodStrings,
      });
      expect(androidTestCertErrs.some((e) => /test code-signing certificate/i.test(e))).toBe(true);

      // OTA leakage into non-dogfood Android manifest + strings.xml fails hard
      const leakedAndroid = validatePrebuiltAndroidManifestXml(dogfoodManifestXml, {
        variant: 'production',
        dogfoodOtaEnabled: false,
        stringsXml: dogfoodStrings,
      });
      expect(leakedAndroid.some((e) => e.includes('expo.modules.updates.ENABLED'))).toBe(true);
      expect(leakedAndroid.some((e) => e.includes('EXPO_UPDATE_URL'))).toBe(true);
      expect(leakedAndroid.some((e) => e.includes('CODE_SIGNING_CERTIFICATE'))).toBe(true);
      expect(leakedAndroid.some((e) => e.includes('CODE_SIGNING_METADATA'))).toBe(true);
      expect(leakedAndroid.some((e) => e.includes('EXPO_RUNTIME_VERSION'))).toBe(true);
      expect(leakedAndroid.some((e) => e.includes('BUILD_CHANNEL'))).toBe(true);

      // Android .aab archive checks: dogfood fingerprint parity & non-dogfood leakage
      const fpFile = path.join(tmp, 'fingerprint');
      fs.writeFileSync(fpFile, `${SAMPLE_RUNTIME_FINGERPRINT}\n`);
      const dogfoodCfgPath = path.join(tmp, 'dogfood-app.config');
      fs.writeFileSync(
        dogfoodCfgPath,
        JSON.stringify({
          name: prodIdentity.displayName,
          slug: 'outpost',
          scheme: prodIdentity.oauth.scheme,
          ios: { bundleIdentifier: prodIdentity.ios.bundleIdentifier },
          android: { package: prodIdentity.android.applicationId },
          updates: {
            enabled: true,
            url: 'https://updates.outpost.tumbleweedlabs.com/api/manifest',
            checkAutomatically: 'ON_ERROR_RECOVERY',
            fallbackToCacheTimeout: 0,
          },
          runtimeVersion: { policy: 'fingerprint' },
          extra: {
            outpostIdentity: prodIdentity,
            outpostBuild: {
              gitSha: SAMPLE_DOGFOOD_GIT_SHA,
              channel: 'dogfood',
              dogfoodOtaEnabled: true,
            },
          },
        }),
      );

      expect(
        validateAndroidAabEmbeddedConfigEntries({
          entries: [
            'base/manifest/AndroidManifest.xml',
            'base/assets/app.config',
            'base/assets/fingerprint',
          ],
          embeddedConfigPath: dogfoodCfgPath,
          fingerprintFilePath: fpFile,
          identity: prodIdentity,
          hostAppId: prodIdentity.android.applicationId,
          dogfoodOtaEnabled: true,
          expectedRuntimeVersion: SAMPLE_RUNTIME_FINGERPRINT,
          expectedGitSha: SAMPLE_DOGFOOD_GIT_SHA,
        }),
      ).toEqual([]);

      // Mismatched fingerprint in Android .aab fails
      const mismatchAab = validateAndroidAabEmbeddedConfigEntries({
        entries: [
          'base/manifest/AndroidManifest.xml',
          'base/assets/app.config',
          'base/assets/fingerprint',
        ],
        embeddedConfigPath: dogfoodCfgPath,
        fingerprintFilePath: fpFile,
        identity: prodIdentity,
        hostAppId: prodIdentity.android.applicationId,
        dogfoodOtaEnabled: true,
        expectedRuntimeVersion: 'ffffffffffffffffffffffffffffffffffffffff',
        expectedGitSha: SAMPLE_DOGFOOD_GIT_SHA,
      });
      expect(mismatchAab.some((e) => e.includes(SAMPLE_RUNTIME_FINGERPRINT))).toBe(true);

      // Leaked base/assets/fingerprint in non-dogfood .aab fails
      const releaseCfgPath = path.join(tmp, 'release-app.config');
      fs.writeFileSync(
        releaseCfgPath,
        JSON.stringify({
          name: prodIdentity.displayName,
          slug: 'outpost',
          scheme: prodIdentity.oauth.scheme,
          ios: { bundleIdentifier: prodIdentity.ios.bundleIdentifier },
          android: { package: prodIdentity.android.applicationId },
          updates: { enabled: false, checkAutomatically: 'NEVER' },
          extra: {
            outpostIdentity: prodIdentity,
            outpostBuild: { channel: 'release', dogfoodOtaEnabled: false },
          },
        }),
      );
      const leakedFpAab = validateAndroidAabEmbeddedConfigEntries({
        entries: [
          'base/manifest/AndroidManifest.xml',
          'base/assets/app.config',
          'base/assets/fingerprint',
        ],
        embeddedConfigPath: releaseCfgPath,
        identity: prodIdentity,
        hostAppId: prodIdentity.android.applicationId,
        dogfoodOtaEnabled: false,
      });
      expect(leakedFpAab.some((e) => e.includes('fingerprint'))).toBe(true);
    });

    it('passes end-to-end prebuild verification across default production, development, and dogfood production fixtures', () => {
      const configuredTeamId = manifest.publisher.iosTeamId ?? '89YC3TME7T';

      // 1. Default production (release, OTA disabled)
      const prodRoot = makeTempDir('outpost-matrix-prod-');
      const prodDirs = writeValidPrebuiltDirs(prodRoot, {
        variant: 'production',
        dogfoodOta: false,
        teamId: configuredTeamId,
        includeGoogleServices: true,
      });
      expect(
        checkPrebuiltManifests({
          mobileRoot: MOBILE_ROOT,
          iosDir: prodDirs.iosDir,
          androidDir: prodDirs.androidDir,
          platform: 'all',
          variant: 'production',
          requireTeamId: true,
          requireGoogleServices: true,
          env: { APPLE_TEAM_ID: configuredTeamId },
        }),
      ).toEqual({ ok: true, errors: [] });

      // 2. Development (OTA disabled)
      const devRoot = makeTempDir('outpost-matrix-dev-');
      const devDirs = writeValidPrebuiltDirs(devRoot, {
        variant: 'development',
        dogfoodOta: false,
        teamId: configuredTeamId,
        includeGoogleServices: true,
      });
      expect(
        checkPrebuiltManifests({
          mobileRoot: MOBILE_ROOT,
          iosDir: devDirs.iosDir,
          androidDir: devDirs.androidDir,
          platform: 'all',
          variant: 'development',
          requireTeamId: true,
          requireGoogleServices: true,
          env: { APPLE_TEAM_ID: configuredTeamId },
        }),
      ).toEqual({ ok: true, errors: [] });

      // 3. Dogfood production (OTA enabled, test cert opt-in)
      const dogfoodRoot = makeTempDir('outpost-matrix-dogfood-');
      const dogfoodDirs = writeValidPrebuiltDirs(dogfoodRoot, {
        variant: 'production',
        dogfoodOta: true,
        teamId: configuredTeamId,
        includeGoogleServices: true,
        certificatePem: TEST_CERT_PEM,
        gitSha: SAMPLE_DOGFOOD_GIT_SHA,
      });
      expect(
        checkPrebuiltManifests({
          mobileRoot: MOBILE_ROOT,
          iosDir: dogfoodDirs.iosDir,
          androidDir: dogfoodDirs.androidDir,
          platform: 'all',
          variant: 'production',
          requireTeamId: true,
          requireGoogleServices: true,
          env: {
            APPLE_TEAM_ID: configuredTeamId,
            OUTPOST_MOBILE_DOGFOOD_OTA: '1',
            OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG: '1',
            OUTPOST_MOBILE_OTA_CERT_PATH: './certs/test-certificate.pem',
            OUTPOST_MOBILE_GIT_SHA: SAMPLE_DOGFOOD_GIT_SHA,
          },
        }),
      ).toEqual({ ok: true, errors: [] });

      // 4. Rejects missing Expo.plist / strings.xml and forbidden dogfood+development combination
      const missingFilesRoot = makeTempDir('outpost-matrix-missing-');
      const missingFilesDirs = writeValidPrebuiltDirs(missingFilesRoot, {
        variant: 'production',
        dogfoodOta: false,
        omitExpoPlist: true,
        omitStringsXml: true,
      });
      const missingResult = checkPrebuiltManifests({
        mobileRoot: MOBILE_ROOT,
        iosDir: missingFilesDirs.iosDir,
        androidDir: missingFilesDirs.androidDir,
        platform: 'all',
        variant: 'production',
        env: {},
      });
      expect(missingResult.ok).toBe(false);
      expect(missingResult.errors.some((e) => e.includes('Expo.plist'))).toBe(true);
      expect(missingResult.errors.some((e) => e.includes('strings.xml'))).toBe(true);

      const forbiddenDevDogfood = checkPrebuiltManifests({
        mobileRoot: MOBILE_ROOT,
        iosDir: devDirs.iosDir,
        androidDir: devDirs.androidDir,
        platform: 'all',
        variant: 'development',
        dogfoodOtaEnabled: true,
        env: {},
      });
      expect(forbiddenDevDogfood.ok).toBe(false);
      expect(
        forbiddenDevDogfood.errors.some((e) => /forbidden on APP_VARIANT="development"/i.test(e)),
      ).toBe(true);
    });

    it('rejects OTA leakage in archived public app.config and enforces Android standalone CLI fingerprint parity', () => {
      const tmp = makeTempDir('outpost-embedded-ota-leak-');
      const prodIdentity = resolveIdentity(manifest, 'production', {});

      // Non-dogfood embedded app.config with leaked updates.url, enabled=true, cert, and wrong channel
      const leakedConfig = {
        name: prodIdentity.displayName,
        slug: 'outpost',
        scheme: prodIdentity.oauth.scheme,
        ios: { bundleIdentifier: prodIdentity.ios.bundleIdentifier },
        android: { package: prodIdentity.android.applicationId },
        updates: {
          enabled: true,
          url: 'https://updates.outpost.tumbleweedlabs.com/api/manifest',
          codeSigningCertificate: './certs/test-certificate.pem',
          codeSigningMetadata: { keyid: 'main', alg: 'rsa-v1_5-sha256' },
        },
        runtimeVersion: { policy: 'fingerprint' },
        extra: {
          outpostIdentity: prodIdentity,
          outpostBuild: { channel: 'dogfood', dogfoodOtaEnabled: true },
        },
      };
      const leakedErrs = validateEmbeddedAppConfig(leakedConfig, {
        identity: prodIdentity,
        platform: 'android',
        hostAppId: prodIdentity.android.applicationId,
        dogfoodOtaEnabled: false,
      });
      expect(leakedErrs.some((e) => e.includes('updates.enabled'))).toBe(true);
      expect(leakedErrs.some((e) => e.includes('updates.url'))).toBe(true);
      expect(leakedErrs.some((e) => e.includes('updates.codeSigningCertificate'))).toBe(true);
      expect(leakedErrs.some((e) => e.includes('runtimeVersion'))).toBe(true);
      expect(leakedErrs.some((e) => e.includes('outpostBuild.channel'))).toBe(true);

      // Android standalone CLI: --embedded-config + --fingerprint-file + --dogfood-ota + --expected-runtime-version
      const dogfoodCfgPath = path.join(tmp, 'app.config');
      fs.writeFileSync(
        dogfoodCfgPath,
        JSON.stringify({
          name: prodIdentity.displayName,
          slug: 'outpost',
          scheme: prodIdentity.oauth.scheme,
          ios: { bundleIdentifier: prodIdentity.ios.bundleIdentifier },
          android: { package: prodIdentity.android.applicationId },
          updates: {
            enabled: true,
            url: 'https://updates.outpost.tumbleweedlabs.com/api/manifest',
            checkAutomatically: 'ON_ERROR_RECOVERY',
            fallbackToCacheTimeout: 0,
          },
          runtimeVersion: { policy: 'fingerprint' },
          extra: {
            outpostIdentity: prodIdentity,
            outpostBuild: {
              gitSha: SAMPLE_DOGFOOD_GIT_SHA,
              channel: 'dogfood',
              dogfoodOtaEnabled: true,
            },
          },
        }),
      );
      const fpPath = path.join(tmp, 'fingerprint');
      fs.writeFileSync(fpPath, `${SAMPLE_RUNTIME_FINGERPRINT}\n`);

      const cliOk = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'android',
          '--variant',
          'production',
          '--embedded-config',
          dogfoodCfgPath,
          '--fingerprint-file',
          fpPath,
          '--host-app-id',
          'com.tumbleweedlabs.outpost',
          '--dogfood-ota',
          '--expected-git-sha',
          SAMPLE_DOGFOOD_GIT_SHA,
          '--expected-runtime-version',
          SAMPLE_RUNTIME_FINGERPRINT,
        ],
        { encoding: 'utf8' },
      );
      expect(cliOk.status).toBe(0);

      const cliMismatch = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'android',
          '--variant',
          'production',
          '--embedded-config',
          dogfoodCfgPath,
          '--fingerprint-file',
          fpPath,
          '--host-app-id',
          'com.tumbleweedlabs.outpost',
          '--dogfood-ota',
          '--expected-git-sha',
          SAMPLE_DOGFOOD_GIT_SHA,
          '--expected-runtime-version',
          'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        ],
        { encoding: 'utf8' },
      );
      expect(cliMismatch.status).toBe(1);
      expect(cliMismatch.stderr).toContain(SAMPLE_RUNTIME_FINGERPRINT);
    });

    it('rejects disabled anti-bricking measures, non-empty request headers, empty/malformed/omitted --expected-runtime-version, missing Android --fingerprint-file, and verifies --aab ZIP archives', () => {
      const tmp = makeTempDir('outpost-critic-guards-');
      const prodIdentity = resolveIdentity(manifest, 'production', {});

      // m2: iOS anti-bricking disabled & non-empty EXUpdatesRequestHeaders
      const iosInsecure = validateIosExpoPlistXml(
        buildValidIosExpoPlistXml({
          dogfoodOta: true,
          certificatePem: TEST_CERT_PEM,
          disableAntiBrickingMeasures: true,
          requestHeaders: { 'X-Evil': '1' },
        }),
        { variant: 'production', dogfoodOtaEnabled: true, allowTestOtaConfig: true },
      );
      expect(iosInsecure.some((e) => e.includes('EXUpdatesDisableAntiBrickingMeasures'))).toBe(
        true,
      );
      expect(iosInsecure.some((e) => e.includes('EXUpdatesRequestHeaders'))).toBe(true);

      // Explicit false + empty headers dict passes
      expect(
        validateIosExpoPlistXml(
          buildValidIosExpoPlistXml({
            dogfoodOta: true,
            certificatePem: TEST_CERT_PEM,
            disableAntiBrickingMeasures: false,
            requestHeaders: {},
          }),
          { variant: 'production', dogfoodOtaEnabled: true, allowTestOtaConfig: true },
        ),
      ).toEqual([]);

      // m2: Android anti-bricking disabled & non-empty UPDATES_CONFIGURATION_REQUEST_HEADERS_KEY
      const dogfoodStrings = buildValidAndroidStringsXml({
        variant: 'production',
        dogfoodOta: true,
        gitSha: SAMPLE_DOGFOOD_GIT_SHA,
        runtimeVersion: 'file:fingerprint',
      });
      const androidInsecureXml = buildValidAndroidManifestXml({
        variant: 'production',
        dogfoodOta: true,
        codeSigningCertPem: TEST_CERT_PEM,
        extraMetaData: [
          '    <meta-data android:name="expo.modules.updates.DISABLE_ANTI_BRICKING_MEASURES" android:value="true" />',
          '    <meta-data android:name="expo.modules.updates.UPDATES_CONFIGURATION_REQUEST_HEADERS_KEY" android:value="{&quot;X-Custom&quot;:&quot;1&quot;}" />',
        ],
      });
      const androidInsecureErrs = validatePrebuiltAndroidManifestXml(androidInsecureXml, {
        variant: 'production',
        dogfoodOtaEnabled: true,
        allowTestOtaConfig: true,
        stringsXml: dogfoodStrings,
      });
      expect(androidInsecureErrs.some((e) => e.includes('DISABLE_ANTI_BRICKING_MEASURES'))).toBe(
        true,
      );
      expect(
        androidInsecureErrs.some((e) => e.includes('UPDATES_CONFIGURATION_REQUEST_HEADERS_KEY')),
      ).toBe(true);

      // M2: empty or malformed --expected-runtime-version, omitted in dogfood archive, and missing Android --fingerprint-file
      const dogfoodCfg = {
        name: prodIdentity.displayName,
        slug: 'outpost',
        scheme: prodIdentity.oauth.scheme,
        ios: { bundleIdentifier: prodIdentity.ios.bundleIdentifier },
        android: { package: prodIdentity.android.applicationId },
        updates: {
          enabled: true,
          url: 'https://updates.outpost.tumbleweedlabs.com/api/manifest',
          checkAutomatically: 'ON_ERROR_RECOVERY',
          fallbackToCacheTimeout: 0,
        },
        runtimeVersion: { policy: 'fingerprint' },
        extra: {
          outpostIdentity: prodIdentity,
          outpostBuild: {
            gitSha: SAMPLE_DOGFOOD_GIT_SHA,
            channel: 'dogfood',
            dogfoodOtaEnabled: true,
          },
        },
      };
      const dogfoodCfgPath = path.join(tmp, 'dogfood-app.config');
      fs.writeFileSync(dogfoodCfgPath, JSON.stringify(dogfoodCfg));
      const fpPath = path.join(tmp, 'fingerprint');
      fs.writeFileSync(fpPath, `${SAMPLE_RUNTIME_FINGERPRINT}\n`);

      // Empty --expected-runtime-version "" rejected with exit 2
      const emptyRvCli = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'android',
          '--variant',
          'production',
          '--embedded-config',
          dogfoodCfgPath,
          '--fingerprint-file',
          fpPath,
          '--dogfood-ota',
          '--expected-runtime-version',
          '',
        ],
        { encoding: 'utf8' },
      );
      expect(emptyRvCli.status).toBe(2);
      expect(emptyRvCli.stderr).toMatch(/Missing value for --expected-runtime-version/i);

      // Malformed non-40-hex --expected-runtime-version rejected with exit 1
      const badRvCli = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'android',
          '--variant',
          'production',
          '--embedded-config',
          dogfoodCfgPath,
          '--fingerprint-file',
          fpPath,
          '--dogfood-ota',
          '--expected-runtime-version',
          'not-a-valid-sha1',
        ],
        { encoding: 'utf8' },
      );
      expect(badRvCli.status).toBe(1);
      expect(badRvCli.stderr).toMatch(/40-character lowercase hexadecimal/i);

      // Omitted --expected-runtime-version in dogfood archive mode rejected
      const omittedRv = checkPrebuiltManifests({
        mobileRoot: MOBILE_ROOT,
        platform: 'android',
        variant: 'production',
        embeddedConfigPath: dogfoodCfgPath,
        fingerprintFilePath: fpPath,
        hostAppId: prodIdentity.android.applicationId,
        dogfoodOtaEnabled: true,
        expectedGitSha: SAMPLE_DOGFOOD_GIT_SHA,
        env: {},
      });
      expect(omittedRv.ok).toBe(false);
      expect(omittedRv.errors.some((e) => e.includes('--expected-runtime-version'))).toBe(true);

      // Dogfood --platform android --embedded-config without --fingerprint-file rejected
      const missingAndroidFp = checkPrebuiltManifests({
        mobileRoot: MOBILE_ROOT,
        platform: 'android',
        variant: 'production',
        embeddedConfigPath: dogfoodCfgPath,
        hostAppId: prodIdentity.android.applicationId,
        dogfoodOtaEnabled: true,
        expectedGitSha: SAMPLE_DOGFOOD_GIT_SHA,
        expectedRuntimeVersion: SAMPLE_RUNTIME_FINGERPRINT,
        env: {},
      });
      expect(missingAndroidFp.ok).toBe(false);
      expect(missingAndroidFp.errors.some((e) => e.includes('--fingerprint-file'))).toBe(true);

      // m3: --aab ZIP archive checks (dogfood pass, mismatch fail, omitted rv fail, non-dogfood leak fail, non-dogfood pass)
      const buildAab = (name: string, files: Record<string, string>): string => {
        const aabFile = path.join(tmp, name);
        const py = spawnSync(
          'python3',
          [
            '-c',
            `import json, sys, zipfile
out = sys.argv[1]
files = json.loads(sys.argv[2])
with zipfile.ZipFile(out, 'w') as zf:
    for k, v in files.items():
        zf.writestr(k, v)
`,
            aabFile,
            JSON.stringify(files),
          ],
          { encoding: 'utf8' },
        );
        if (py.status !== 0) {
          throw new Error(`python3 zipfile failed: ${py.stderr}`);
        }
        return aabFile;
      };

      const dogfoodAab = buildAab('dogfood.aab', {
        'base/manifest/AndroidManifest.xml': '<manifest/>',
        'base/assets/app.config': JSON.stringify(dogfoodCfg),
        'base/assets/fingerprint': `${SAMPLE_RUNTIME_FINGERPRINT}\n`,
      });
      expect(
        validateAndroidAabArchive({
          aabPath: dogfoodAab,
          identity: prodIdentity,
          hostAppId: prodIdentity.android.applicationId,
          dogfoodOtaEnabled: true,
          expectedGitSha: SAMPLE_DOGFOOD_GIT_SHA,
          expectedRuntimeVersion: SAMPLE_RUNTIME_FINGERPRINT,
        }),
      ).toEqual([]);

      const aabCliOk = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'android',
          '--variant',
          'production',
          '--aab',
          dogfoodAab,
          '--host-app-id',
          'com.tumbleweedlabs.outpost',
          '--dogfood-ota',
          '--expected-git-sha',
          SAMPLE_DOGFOOD_GIT_SHA,
          '--expected-runtime-version',
          SAMPLE_RUNTIME_FINGERPRINT,
        ],
        { encoding: 'utf8' },
      );
      expect(aabCliOk.status).toBe(0);

      const aabCliMismatch = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'android',
          '--variant',
          'production',
          '--aab',
          dogfoodAab,
          '--host-app-id',
          'com.tumbleweedlabs.outpost',
          '--dogfood-ota',
          '--expected-git-sha',
          SAMPLE_DOGFOOD_GIT_SHA,
          '--expected-runtime-version',
          'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        ],
        { encoding: 'utf8' },
      );
      expect(aabCliMismatch.status).toBe(1);
      expect(aabCliMismatch.stderr).toContain(SAMPLE_RUNTIME_FINGERPRINT);

      const aabCliMissingRv = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--platform',
          'android',
          '--variant',
          'production',
          '--aab',
          dogfoodAab,
          '--host-app-id',
          'com.tumbleweedlabs.outpost',
          '--dogfood-ota',
          '--expected-git-sha',
          SAMPLE_DOGFOOD_GIT_SHA,
        ],
        { encoding: 'utf8' },
      );
      expect(aabCliMissingRv.status).toBe(1);
      expect(aabCliMissingRv.stderr).toMatch(/expected-runtime-version|expectedRuntimeVersion/i);

      const releaseCfg = {
        name: prodIdentity.displayName,
        slug: 'outpost',
        scheme: prodIdentity.oauth.scheme,
        ios: { bundleIdentifier: prodIdentity.ios.bundleIdentifier },
        android: { package: prodIdentity.android.applicationId },
        updates: { enabled: false, checkAutomatically: 'NEVER' },
        extra: {
          outpostIdentity: prodIdentity,
          outpostBuild: { channel: 'release', dogfoodOtaEnabled: false },
        },
      };
      const releaseAab = buildAab('release.aab', {
        'base/manifest/AndroidManifest.xml': '<manifest/>',
        'base/assets/app.config': JSON.stringify(releaseCfg),
      });
      expect(
        validateAndroidAabArchive({
          aabPath: releaseAab,
          identity: prodIdentity,
          hostAppId: prodIdentity.android.applicationId,
          dogfoodOtaEnabled: false,
        }),
      ).toEqual([]);

      const leakedReleaseAab = buildAab('leaked-release.aab', {
        'base/manifest/AndroidManifest.xml': '<manifest/>',
        'base/assets/app.config': JSON.stringify(releaseCfg),
        'base/assets/fingerprint': `${SAMPLE_RUNTIME_FINGERPRINT}\n`,
      });
      const leakedReleaseErrs = validateAndroidAabArchive({
        aabPath: leakedReleaseAab,
        identity: prodIdentity,
        hostAppId: prodIdentity.android.applicationId,
        dogfoodOtaEnabled: false,
      });
      expect(leakedReleaseErrs.some((e) => e.includes('fingerprint'))).toBe(true);
    });

    it('reads binary Info.plist and Expo.plist compiled inside real Xcode .app archives', () => {
      if (process.platform !== 'darwin') {
        return;
      }
      const tmp = makeTempDir('outpost-bplist-archive-');
      const prodIdentity = resolveIdentity(manifest, 'production', {});
      const appDir = path.join(tmp, 'Outpost.app');
      fs.mkdirSync(path.join(appDir, 'EXConstants.bundle'), { recursive: true });
      fs.mkdirSync(path.join(appDir, 'EXUpdates.bundle'), { recursive: true });

      const infoXmlPath = path.join(appDir, 'Info.plist');
      fs.writeFileSync(
        infoXmlPath,
        `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>OutpostBuildChannel</key><string>dogfood</string>
  <key>OutpostNativeGitSha</key><string>${SAMPLE_DOGFOOD_GIT_SHA}</string>
</dict></plist>`,
      );
      const expoXmlPath = path.join(appDir, 'Expo.plist');
      fs.writeFileSync(
        expoXmlPath,
        buildValidIosExpoPlistXml({
          dogfoodOta: true,
          certificatePem: TEST_CERT_PEM,
          runtimeVersion: 'file:fingerprint',
        }),
      );
      // Convert both plists to real Apple binary plist (`bplist00`), matching xcodebuild output.
      expect(
        spawnSync('plutil', ['-convert', 'binary1', infoXmlPath], { encoding: 'utf8' }).status,
      ).toBe(0);
      expect(
        spawnSync('plutil', ['-convert', 'binary1', expoXmlPath], { encoding: 'utf8' }).status,
      ).toBe(0);
      expect(fs.readFileSync(infoXmlPath).subarray(0, 8).toString('ascii')).toBe('bplist00');
      expect(fs.readFileSync(expoXmlPath).subarray(0, 8).toString('ascii')).toBe('bplist00');

      fs.writeFileSync(
        path.join(appDir, 'EXUpdates.bundle', 'fingerprint'),
        `${SAMPLE_RUNTIME_FINGERPRINT}\n`,
      );
      fs.writeFileSync(
        path.join(appDir, 'EXConstants.bundle', 'app.config'),
        JSON.stringify({
          name: 'Outpost',
          slug: 'outpost',
          scheme: prodIdentity.oauth.scheme,
          ios: { bundleIdentifier: prodIdentity.ios.bundleIdentifier },
          android: { package: prodIdentity.android.applicationId },
          runtimeVersion: { policy: 'fingerprint' },
          updates: {
            enabled: true,
            url: 'https://updates.outpost.tumbleweedlabs.com/api/manifest',
            checkAutomatically: 'ON_ERROR_RECOVERY',
            fallbackToCacheTimeout: 0,
          },
          extra: {
            outpostIdentity: prodIdentity,
            outpostBuild: {
              channel: 'dogfood',
              dogfoodOtaEnabled: true,
              gitSha: SAMPLE_DOGFOOD_GIT_SHA,
            },
          },
        }),
      );

      expect(
        validateIosArchivedAppBundle({
          appBundlePath: appDir,
          identity: prodIdentity,
          hostAppId: prodIdentity.ios.bundleIdentifier,
          dogfoodOtaEnabled: true,
          allowTestOtaConfig: true,
          expectedCertificatePem: TEST_CERT_PEM,
          expectedGitSha: SAMPLE_DOGFOOD_GIT_SHA,
          expectedRuntimeVersion: SAMPLE_RUNTIME_FINGERPRINT,
        }),
      ).toEqual([]);
    });
  });
});
