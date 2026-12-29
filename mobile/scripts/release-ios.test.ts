/** @jest-environment node */
import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { IOS_BACKGROUND_TASK_IDENTIFIERS, loadIdentityManifest } from '../plugins';
import { parsePlistXml } from './check-prebuilt-manifest.mjs';

const execFileAsync = promisify(execFile);
const MOBILE_ROOT = path.resolve(__dirname, '..');
const MANIFEST_TEAM_ID = loadIdentityManifest().publisher.iosTeamId ?? '89YC3TME7T';
const RELEASE_IOS_SCRIPT = path.join(MOBILE_ROOT, 'scripts', 'release-ios.sh');
const TEST_CERT_PATH = path.join(MOBILE_ROOT, 'certs', 'test-certificate.pem');
const TEST_CERT_PEM = fs.readFileSync(TEST_CERT_PATH, 'utf8');
const SAMPLE_GIT_SHA = '11223344556677889900aabbccddeeff00112233';
const SAMPLE_RUNTIME_FP = '0123456789abcdef0123456789abcdef01234567';
const MISMATCHED_RUNTIME_FP = 'fedcba9876543210fedcba9876543210fedcba98';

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

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function writeMinimalValidPrebuiltIosFixture(
  mobileDir: string,
  options: { readonly dogfoodOta: boolean; readonly gitSha?: string },
): void {
  const iosDir = path.join(mobileDir, 'ios');
  const mainDir = path.join(iosDir, 'Outpost');
  const nseDir = path.join(iosDir, 'OutpostNotificationService');
  const shareDir = path.join(iosDir, 'OutpostShareExtension');
  const fpDir = path.join(iosDir, 'OutpostFileProvider');
  const supportingDir = path.join(mainDir, 'Supporting');
  const projDir = path.join(iosDir, 'Outpost.xcodeproj');

  for (const dir of [mainDir, nseDir, shareDir, fpDir, supportingDir, projDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const bundleId = 'com.tumbleweedlabs.outpost';
  const appGroup = `group.${bundleId}`;
  const keychainGroup = `$(AppIdentifierPrefix)${bundleId}`;
  const buildChannel = options.dogfoodOta ? 'dogfood' : 'release';
  const provenanceBlock = options.dogfoodOta
    ? `  <key>OutpostBuildChannel</key>\n  <string>${buildChannel}</string>\n  <key>OutpostNativeGitSha</key>\n  <string>${options.gitSha ?? SAMPLE_GIT_SHA}</string>`
    : `  <key>OutpostBuildChannel</key>\n  <string>${buildChannel}</string>`;

  fs.writeFileSync(
    path.join(mainDir, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>${bundleId}</string>
      </array>
    </dict>
  </array>
  <key>CFBundleDocumentTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeName</key>
      <string>iCalendar Event</string>
      <key>LSHandlerRank</key>
      <string>Alternate</string>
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
  </array>
  <key>LSSupportsOpeningDocumentsInPlace</key>
  <false/>
  <key>UIBackgroundModes</key>
  <array>
    <string>audio</string>
    <string>fetch</string>
    <string>processing</string>
    <string>remote-notification</string>
  </array>
  <key>BGTaskSchedulerPermittedIdentifiers</key>
  <array>
${IOS_BACKGROUND_TASK_IDENTIFIERS.map((id: string) => `    <string>${id}</string>`).join('\n')}
  </array>
  <key>NSFaceIDUsageDescription</key>
  <string>Outpost uses Face ID to unlock the app when you enable App Lock.</string>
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
  <false/>
${provenanceBlock}
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <false/>
  </dict>
</dict>
</plist>
`,
  );

  fs.writeFileSync(
    path.join(mainDir, 'Outpost.entitlements'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>aps-environment</key>
  <string>development</string>
  <key>com.apple.security.application-groups</key>
  <array>
    <string>${appGroup}</string>
  </array>
  <key>keychain-access-groups</key>
  <array>
    <string>${keychainGroup}</string>
  </array>
</dict>
</plist>
`,
  );

  const expoPlistEntries = options.dogfoodOta
    ? [
        '  <key>EXUpdatesEnabled</key>\n  <true/>',
        '  <key>EXUpdatesCheckOnLaunch</key>\n  <string>ERROR_RECOVERY_ONLY</string>',
        '  <key>EXUpdatesLaunchWaitMs</key>\n  <integer>0</integer>',
        '  <key>EXUpdatesURL</key>\n  <string>https://updates.outpost.tumbleweedlabs.com/api/manifest</string>',
        `  <key>EXUpdatesCodeSigningCertificate</key>\n  <string>${escapeXml(TEST_CERT_PEM)}</string>`,
        '  <key>EXUpdatesCodeSigningMetadata</key>\n  <dict>\n    <key>keyid</key>\n    <string>main</string>\n    <key>alg</key>\n    <string>rsa-v1_5-sha256</string>\n  </dict>',
        '  <key>EXUpdatesRuntimeVersion</key>\n  <string>file:fingerprint</string>',
      ]
    : [
        '  <key>EXUpdatesEnabled</key>\n  <false/>',
        '  <key>EXUpdatesCheckOnLaunch</key>\n  <string>NEVER</string>',
        '  <key>EXUpdatesLaunchWaitMs</key>\n  <integer>0</integer>',
      ];

  fs.writeFileSync(
    path.join(supportingDir, 'Expo.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${expoPlistEntries.join('\n')}
</dict>
</plist>
`,
  );

  const extEntitlements = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.application-groups</key>
  <array>
    <string>${appGroup}</string>
  </array>
  <key>keychain-access-groups</key>
  <array>
    <string>${keychainGroup}</string>
  </array>
</dict>
</plist>
`;

  fs.writeFileSync(
    path.join(nseDir, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}.notification-service</string>
  <key>CFBundlePackageType</key>
  <string>XPC!</string>
  <key>CFBundleShortVersionString</key>
  <string>$(MARKETING_VERSION)</string>
  <key>CFBundleVersion</key>
  <string>$(CURRENT_PROJECT_VERSION)</string>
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
  <false/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <false/>
  </dict>
</dict>
</plist>
`,
  );
  fs.writeFileSync(path.join(nseDir, 'OutpostNotificationService.entitlements'), extEntitlements);

  fs.writeFileSync(
    path.join(shareDir, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}.share</string>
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
      <dict>
        <key>NSExtensionActivationSupportsFileWithMaxCount</key>
        <integer>20</integer>
        <key>NSExtensionActivationSupportsText</key>
        <true/>
      </dict>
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
  <key>OutpostOAuthScheme</key>
  <string>${bundleId}</string>
  <key>NSFaceIDUsageDescription</key>
  <string>Unlock Outpost to choose a Drive folder when sharing.</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <false/>
  </dict>
</dict>
</plist>
`,
  );
  fs.writeFileSync(path.join(shareDir, 'OutpostShareExtension.entitlements'), extEntitlements);

  fs.writeFileSync(
    path.join(fpDir, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}.file-provider</string>
  <key>CFBundlePackageType</key>
  <string>XPC!</string>
  <key>CFBundleShortVersionString</key>
  <string>$(MARKETING_VERSION)</string>
  <key>CFBundleVersion</key>
  <string>$(CURRENT_PROJECT_VERSION)</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionFileProviderDocumentGroup</key>
    <string>${appGroup}</string>
    <key>NSExtensionFileProviderSupportsEnumeration</key>
    <true/>
    <key>NSExtensionPointIdentifier</key>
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
`,
  );
  fs.writeFileSync(path.join(fpDir, 'OutpostFileProvider.entitlements'), extEntitlements);

  fs.writeFileSync(
    path.join(projDir, 'project.pbxproj'),
    `DEVELOPMENT_TEAM = ${MANIFEST_TEAM_ID};\n`,
  );
}

function createIsolatedMobileSandbox(options: {
  readonly dogfoodOta: boolean;
  readonly archivedRuntimeFingerprint?: string;
  readonly forceCrossPlatformShims?: boolean;
}): {
  readonly mobileDir: string;
  readonly releaseScriptPath: string;
  readonly shimBinDir: string;
  readonly captureDir: string;
  readonly ascKeyPath: string;
  readonly p12Path: string;
  readonly plistBuddyPath?: string;
} {
  const root = makeTempDir('outpost-release-ios-');
  const mobileDir = path.join(root, 'mobile');
  const scriptsDir = path.join(mobileDir, 'scripts');
  const shimBinDir = path.join(root, 'shims');
  const captureDir = path.join(root, 'capture');
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(shimBinDir, { recursive: true });
  fs.mkdirSync(captureDir, { recursive: true });

  for (const name of [
    'identity.manifest.json',
    'package.json',
    'plugins',
    'certs',
    'node_modules',
    'fingerprint.config.js',
    'native-compat.json',
  ]) {
    const src = path.join(MOBILE_ROOT, name);
    if (fs.existsSync(src)) {
      fs.symlinkSync(src, path.join(mobileDir, name));
    }
  }

  for (const scriptName of [
    'compute-build-number.mjs',
    'compute-fingerprint.mjs',
    'check-prebuilt-manifest.mjs',
    'assign-testflight-group.mjs',
  ]) {
    fs.copyFileSync(
      path.join(MOBILE_ROOT, 'scripts', scriptName),
      path.join(scriptsDir, scriptName),
    );
  }
  const releaseScriptPath = path.join(scriptsDir, 'release-ios.sh');
  fs.copyFileSync(RELEASE_IOS_SCRIPT, releaseScriptPath);
  fs.chmodSync(releaseScriptPath, 0o755);

  writeMinimalValidPrebuiltIosFixture(mobileDir, { dogfoodOta: options.dogfoodOta });

  const { privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const ascKeyPath = path.join(root, 'AuthKey_TEST123456.p8');
  fs.writeFileSync(ascKeyPath, privateKey, { mode: 0o600 });
  const p12Path = path.join(root, 'dist.p12');
  fs.writeFileSync(p12Path, Buffer.from('fake-p12-bytes'), { mode: 0o600 });

  let plistBuddyPath: string | undefined;
  if (process.platform !== 'darwin' || options.forceCrossPlatformShims) {
    // Shim `uname` so release-ios.sh runs cleanly on Linux CI (`ubuntu-latest`).
    fs.writeFileSync(
      path.join(shimBinDir, 'uname'),
      `#!/usr/bin/env bash
if [[ "\${1:-}" == "-s" || "$#" -eq 0 ]]; then
  echo "Darwin"
  exit 0
fi
exec /usr/bin/env -S PATH="/usr/bin:/bin" uname "$@"
`,
      { mode: 0o755 },
    );

    // Minimal Node-backed PlistBuddy shim supporting Print/Set/Add on XML plists.
    plistBuddyPath = path.join(shimBinDir, 'PlistBuddy');
    fs.writeFileSync(
      plistBuddyPath,
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const cIdx = args.indexOf('-c');
if (cIdx === -1 || cIdx + 1 >= args.length || cIdx + 2 >= args.length) {
  process.exit(1);
}
const cmd = args[cIdx + 1].trim();
const plistPath = args[cIdx + 2];
const xml = fs.readFileSync(plistPath, 'utf8');

function escapeRegExp(s) {
  return s.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
}

const printMatch = cmd.match(/^Print\\s+:([^\\s]+)$/);
if (printMatch) {
  const key = printMatch[1];
  const re = new RegExp('<key>' + escapeRegExp(key) + '</key>\\\\s*<string>([\\\\s\\\\S]*?)</string>');
  const m = xml.match(re);
  if (!m) process.exit(1);
  process.stdout.write(m[1] + '\\n');
  process.exit(0);
}

const setMatch = cmd.match(/^Set\\s+:([^\\s]+)\\s+(.+)$/);
if (setMatch) {
  const [, key, val] = setMatch;
  const re = new RegExp('(<key>' + escapeRegExp(key) + '</key>\\\\s*<string>)([\\\\s\\\\S]*?)(</string>)');
  if (!re.test(xml)) process.exit(1);
  fs.writeFileSync(plistPath, xml.replace(re, '$1' + val + '$3'), 'utf8');
  process.exit(0);
}

const addMatch = cmd.match(/^Add\\s+:([^\\s]+)\\s+string\\s+(.+)$/);
if (addMatch) {
  const [, key, val] = addMatch;
  const updated = xml.replace(/<\\/dict>\\s*<\\/plist>/, '  <key>' + key + '</key>\\n  <string>' + val + '</string>\\n</dict>\\n</plist>');
  fs.writeFileSync(plistPath, updated, 'utf8');
  process.exit(0);
}

process.exit(1);
`,
      { mode: 0o755 },
    );
  }

  // Stub security (ephemeral Keychain ops)
  fs.writeFileSync(
    path.join(shimBinDir, 'security'),
    `#!/usr/bin/env bash
case "$1" in
  list-keychains)
    if [[ "$*" != *" -s "* ]]; then
      echo '    "/Users/test/Library/Keychains/login.keychain-db"'
    fi
    ;;
  find-identity)
    echo '  1) AAAA1111 "Apple Distribution: Test (${MANIFEST_TEAM_ID})"'
    echo '     1 valid identities found'
    ;;
esac
exit 0
`,
    { mode: 0o755 },
  );

  // Stub pod
  fs.writeFileSync(
    path.join(shimBinDir, 'pod'),
    `#!/usr/bin/env bash
printf 'APP_VARIANT=%s\\nOUTPOST_MOBILE_DOGFOOD_OTA=%s\\nOUTPOST_MOBILE_BUILD_CHANNEL=%s\\nOUTPOST_MOBILE_GIT_SHA=%s\\n' \\
  "\${APP_VARIANT-<unset>}" "\${OUTPOST_MOBILE_DOGFOOD_OTA-<unset>}" "\${OUTPOST_MOBILE_BUILD_CHANNEL-<unset>}" "\${OUTPOST_MOBILE_GIT_SHA-<unset>}" \\
  > ${JSON.stringify(path.join(captureDir, 'pod-env.txt'))}
exit 0
`,
    { mode: 0o755 },
  );

  // Stub npx (captures prebuild env)
  fs.writeFileSync(
    path.join(shimBinDir, 'npx'),
    `#!/usr/bin/env bash
printf 'APP_VARIANT=%s\\nOUTPOST_MOBILE_DOGFOOD_OTA=%s\\nOUTPOST_MOBILE_BUILD_CHANNEL=%s\\nOUTPOST_MOBILE_GIT_SHA=%s\\n' \\
  "\${APP_VARIANT-<unset>}" "\${OUTPOST_MOBILE_DOGFOOD_OTA-<unset>}" "\${OUTPOST_MOBILE_BUILD_CHANNEL-<unset>}" "\${OUTPOST_MOBILE_GIT_SHA-<unset>}" \\
  > ${JSON.stringify(path.join(captureDir, 'prebuild-env.txt'))}
exit 0
`,
    { mode: 0o755 },
  );

  // Stub xcodebuild: creates a realistic archived .app bundle on `archive` and
  // captures ExportOptions.plist + invocation flag on `-exportArchive`.
  const archivedFp = options.archivedRuntimeFingerprint ?? SAMPLE_RUNTIME_FP;
  fs.writeFileSync(
    path.join(shimBinDir, 'xcodebuild'),
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "archive" ]]; then
  printf 'APP_VARIANT=%s\\nOUTPOST_MOBILE_DOGFOOD_OTA=%s\\nOUTPOST_MOBILE_BUILD_CHANNEL=%s\\nOUTPOST_MOBILE_GIT_SHA=%s\\n' \\
    "\${APP_VARIANT-<unset>}" "\${OUTPOST_MOBILE_DOGFOOD_OTA-<unset>}" "\${OUTPOST_MOBILE_BUILD_CHANNEL-<unset>}" "\${OUTPOST_MOBILE_GIT_SHA-<unset>}" \\
    > ${JSON.stringify(path.join(captureDir, 'archive-env.txt'))}
  archive_path=""
  marketing_version=""
  build_number=""
  while (($# > 0)); do
    case "$1" in
      -archivePath) archive_path="$2"; shift 2 ;;
      MARKETING_VERSION=*) marketing_version="\${1#MARKETING_VERSION=}"; shift ;;
      CURRENT_PROJECT_VERSION=*) build_number="\${1#CURRENT_PROJECT_VERSION=}"; shift ;;
      *) shift ;;
    esac
  done
  app_dir="$archive_path/Products/Applications/Outpost.app"
  mkdir -p "$app_dir/EXConstants.bundle" "$app_dir/PlugIns/OutpostNotificationService.appex" "$app_dir/PlugIns/OutpostShareExtension.appex" "$app_dir/PlugIns/OutpostFileProvider.appex"
  cp ${JSON.stringify(path.join(mobileDir, 'ios', 'Outpost', 'Supporting', 'Expo.plist'))} "$app_dir/Expo.plist"
  cat >"$app_dir/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>com.tumbleweedlabs.outpost</string>
  <key>OutpostIdentityVariant</key>
  <string>production</string>
  <key>OutpostBuildChannel</key>
  <string>${options.dogfoodOta ? 'dogfood' : 'release'}</string>
${options.dogfoodOta ? `  <key>OutpostNativeGitSha</key>\n  <string>${SAMPLE_GIT_SHA}</string>` : ''}
</dict>
</plist>
PLIST
  cat >"$app_dir/EXConstants.bundle/app.config" <<JSON
${JSON.stringify({
  name: 'Outpost',
  scheme: 'com.tumbleweedlabs.outpost',
  ios: { bundleIdentifier: 'com.tumbleweedlabs.outpost' },
  android: { package: 'com.tumbleweedlabs.outpost' },
  ...(options.dogfoodOta ? { runtimeVersion: { policy: 'fingerprint' } } : {}),
  updates: options.dogfoodOta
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
  extra: {
    outpostIdentity: {
      variant: 'production',
      ios: {
        bundleIdentifier: 'com.tumbleweedlabs.outpost',
        appGroup: 'group.com.tumbleweedlabs.outpost',
      },
      android: { applicationId: 'com.tumbleweedlabs.outpost' },
      oauth: {
        scheme: 'com.tumbleweedlabs.outpost',
        redirectUri: 'com.tumbleweedlabs.outpost:/oauth/callback',
      },
    },
    outpostBuild: options.dogfoodOta
      ? { channel: 'dogfood', dogfoodOtaEnabled: true, gitSha: SAMPLE_GIT_SHA }
      : { channel: 'release', dogfoodOtaEnabled: false },
  },
})}
JSON
  if [[ ${options.dogfoodOta ? '1' : '0'} == "1" ]]; then
    mkdir -p "$app_dir/EXUpdates.bundle"
    printf '%s\\n' ${JSON.stringify(archivedFp)} > "$app_dir/EXUpdates.bundle/fingerprint"
  fi
  for ext in OutpostNotificationService OutpostShareExtension OutpostFileProvider; do
    cat >"$app_dir/PlugIns/\${ext}.appex/Info.plist" <<EXTPLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleShortVersionString</key>
  <string>\${marketing_version}</string>
  <key>CFBundleVersion</key>
  <string>\${build_number}</string>
</dict>
</plist>
EXTPLIST
  done
  exit 0
fi

if [[ "$1" == "-exportArchive" ]]; then
  export_plist=""
  export_path=""
  while (($# > 0)); do
    case "$1" in
      -exportOptionsPlist) export_plist="$2"; shift 2 ;;
      -exportPath) export_path="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  cp "$export_plist" ${JSON.stringify(path.join(captureDir, 'ExportOptions.plist'))}
  printf 'exported\\n' > ${JSON.stringify(path.join(captureDir, 'export-called.txt'))}
  if [[ -n "$export_path" ]]; then
    mkdir -p "$export_path"
    printf 'fake-ipa' > "$export_path/Outpost.ipa"
  fi
  exit 0
fi

exit 1
`,
    { mode: 0o755 },
  );

  return {
    mobileDir,
    releaseScriptPath,
    shimBinDir,
    captureDir,
    ascKeyPath,
    p12Path,
    plistBuddyPath,
  };
}

async function startStubAscServerForRelease(expectedGroupName: string): Promise<{
  readonly baseUrl: string;
  readonly assignedCalls: {
    readonly groupName: string;
    readonly buildNumber: string;
    readonly marketingVersion: string;
  }[];
  readonly close: () => Promise<void>;
}> {
  const assignedCalls: { groupName: string; buildNumber: string; marketingVersion: string }[] = [];
  const assignedBuildIds = new Set<string>();
  let lastQueriedBuildNumber = '';
  let lastQueriedMarketingVersion = '';

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && url.pathname === '/v1/apps') {
      sendJson(200, {
        data: [
          { id: 'app-1', type: 'apps', attributes: { bundleId: 'com.tumbleweedlabs.outpost' } },
        ],
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/betaGroups') {
      const requestedName = url.searchParams.get('filter[name]') ?? '';
      if (requestedName === expectedGroupName) {
        sendJson(200, {
          data: [
            {
              id: 'grp-1',
              type: 'betaGroups',
              attributes: { name: expectedGroupName, isInternalGroup: true },
            },
          ],
        });
      } else {
        sendJson(200, { data: [] });
      }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/builds') {
      lastQueriedBuildNumber = url.searchParams.get('filter[version]') ?? '';
      lastQueriedMarketingVersion = url.searchParams.get('filter[preReleaseVersion.version]') ?? '';
      sendJson(200, {
        data: [
          {
            id: `build-${lastQueriedBuildNumber}`,
            type: 'builds',
            attributes: {
              version: lastQueriedBuildNumber,
              processingState: 'VALID',
              usesNonExemptEncryption: false,
            },
            relationships: {
              preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'prv-1' } },
              buildBetaDetail: { data: { type: 'buildBetaDetails', id: 'bbd-1' } },
            },
          },
        ],
        included: [
          {
            id: 'prv-1',
            type: 'preReleaseVersions',
            attributes: { version: lastQueriedMarketingVersion, platform: 'IOS' },
          },
          {
            id: 'bbd-1',
            type: 'buildBetaDetails',
            attributes: { internalBuildState: 'IN_BETA_TESTING' },
          },
        ],
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/betaGroups/grp-1/relationships/builds') {
      sendJson(200, {
        data: [...assignedBuildIds].map((id) => ({ type: 'builds', id })),
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/betaGroups/grp-1/relationships/builds') {
      assignedBuildIds.add(`build-${lastQueriedBuildNumber}`);
      assignedCalls.push({
        groupName: expectedGroupName,
        buildNumber: lastQueriedBuildNumber,
        marketingVersion: lastQueriedMarketingVersion,
      });
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    assignedCalls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe('mobile/scripts/release-ios.sh (#1563)', () => {
  it('retains APP_VARIANT export ordering before build-number, prebuild, pod, and archive steps', () => {
    const content = fs.readFileSync(RELEASE_IOS_SCRIPT, 'utf8');
    const code = content
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    const exportMatch = code.match(/^export APP_VARIANT=.*$/m);
    expect(exportMatch).not.toBeNull();
    const exportIdx = exportMatch!.index!;
    expect(exportIdx).toBeLessThan(code.indexOf('compute-build-number.mjs'));
    expect(exportIdx).toBeLessThan(code.indexOf('expo prebuild'));
    expect(exportIdx).toBeLessThan(code.indexOf('pod install'));
    expect(exportIdx).toBeLessThan(code.indexOf('xcodebuild archive'));
    expect(code).toContain('testFlightInternalTestingOnly');
    expect(code).toContain('assign-testflight-group.mjs');
  });

  describe('end-to-end release-ios.sh contract (cross-platform)', () => {
    function buildSandboxEnv(
      sandbox: ReturnType<typeof createIsolatedMobileSandbox>,
      extra: Record<string, string>,
    ): NodeJS.ProcessEnv {
      return {
        ...process.env,
        PATH: `${sandbox.shimBinDir}:${process.env.PATH ?? ''}`,
        ...(sandbox.plistBuddyPath ? { PLIST_BUDDY: sandbox.plistBuddyPath } : {}),
        ...extra,
      };
    }

    it('exports dogfood builds with testFlightInternalTestingOnly=true, verifies archived fingerprint parity, and assigns to Dogfood group', async () => {
      const sandbox = createIsolatedMobileSandbox({
        dogfoodOta: true,
        archivedRuntimeFingerprint: SAMPLE_RUNTIME_FP,
      });
      const ascServer = await startStubAscServerForRelease('Dogfood');

      try {
        const result = await execFileAsync(
          'bash',
          [
            sandbox.releaseScriptPath,
            '--channel',
            'dogfood',
            '--min-build-number',
            '40000100',
            '--expected-runtime-version',
            SAMPLE_RUNTIME_FP,
          ],
          {
            encoding: 'utf8',
            env: buildSandboxEnv(sandbox, {
              APP_VARIANT: 'production',
              APPLE_TEAM_ID: MANIFEST_TEAM_ID,
              OUTPOST_MOBILE_VERSION: '0.1.0',
              OUTPOST_MOBILE_DOGFOOD_OTA: '1',
              OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG: '1',
              OUTPOST_MOBILE_OTA_CERT_PATH: TEST_CERT_PATH,
              OUTPOST_MOBILE_GIT_SHA: SAMPLE_GIT_SHA,
              APPLE_DIST_CERT_P12_PATH: sandbox.p12Path,
              APPLE_DIST_CERT_P12_PASSWORD: 'test-password',
              APP_STORE_CONNECT_API_KEY_PATH: sandbox.ascKeyPath,
              APP_STORE_CONNECT_API_KEY_ID: 'TEST123456',
              APP_STORE_CONNECT_API_ISSUER_ID: 'issuer-1',
              OUTPOST_IOS_ASC_API_BASE_URL: ascServer.baseUrl,
            }),
          },
        );

        expect(result.stdout).toContain('channel=dogfood');
        expect(result.stdout).toContain('assigned and verified');

        const exportPlist = parsePlistXml(
          fs.readFileSync(path.join(sandbox.captureDir, 'ExportOptions.plist'), 'utf8'),
        ) as Record<string, unknown>;
        expect(exportPlist.method).toBe('app-store-connect');
        expect(exportPlist.destination).toBe('upload');
        expect(exportPlist.testFlightInternalTestingOnly).toBe(true);

        // Prebuild, pod install, and xcodebuild archive must see identical OUTPOST_MOBILE_* env vars.
        const prebuildEnv = fs.readFileSync(
          path.join(sandbox.captureDir, 'prebuild-env.txt'),
          'utf8',
        );
        const podEnv = fs.readFileSync(path.join(sandbox.captureDir, 'pod-env.txt'), 'utf8');
        const archiveEnv = fs.readFileSync(
          path.join(sandbox.captureDir, 'archive-env.txt'),
          'utf8',
        );
        expect(prebuildEnv).toBe(archiveEnv);
        expect(podEnv).toBe(archiveEnv);
        expect(archiveEnv).toContain('OUTPOST_MOBILE_DOGFOOD_OTA=1');
        expect(archiveEnv).toContain('OUTPOST_MOBILE_BUILD_CHANNEL=dogfood');
        expect(archiveEnv).toContain(`OUTPOST_MOBILE_GIT_SHA=${SAMPLE_GIT_SHA}`);

        expect(ascServer.assignedCalls).toHaveLength(1);
        expect(ascServer.assignedCalls[0]?.groupName).toBe('Dogfood');
        expect(ascServer.assignedCalls[0]?.marketingVersion).toBe('0.1.0');
        // Dogfood channel build numbers are even and strictly greater than --min-build-number 40000100.
        const assignedBuildNum = Number(ascServer.assignedCalls[0]?.buildNumber);
        expect(assignedBuildNum).toBeGreaterThan(40000100);
        expect(assignedBuildNum % 2).toBe(0);
      } finally {
        await ascServer.close();
      }
    });

    it('aborts dogfood build BEFORE -exportArchive upload when archived EXUpdatesRuntimeVersion mismatches expected fingerprint', async () => {
      const sandbox = createIsolatedMobileSandbox({
        dogfoodOta: true,
        archivedRuntimeFingerprint: MISMATCHED_RUNTIME_FP,
      });
      const ascServer = await startStubAscServerForRelease('Dogfood');

      try {
        let failed = false;
        let stderr = '';
        try {
          await execFileAsync(
            'bash',
            [
              sandbox.releaseScriptPath,
              '--channel',
              'dogfood',
              '--expected-runtime-version',
              SAMPLE_RUNTIME_FP,
            ],
            {
              encoding: 'utf8',
              env: buildSandboxEnv(sandbox, {
                APP_VARIANT: 'production',
                APPLE_TEAM_ID: MANIFEST_TEAM_ID,
                OUTPOST_MOBILE_VERSION: '0.1.0',
                OUTPOST_MOBILE_DOGFOOD_OTA: '1',
                OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG: '1',
                OUTPOST_MOBILE_OTA_CERT_PATH: TEST_CERT_PATH,
                OUTPOST_MOBILE_GIT_SHA: SAMPLE_GIT_SHA,
                APPLE_DIST_CERT_P12_PATH: sandbox.p12Path,
                APPLE_DIST_CERT_P12_PASSWORD: 'test-password',
                APP_STORE_CONNECT_API_KEY_PATH: sandbox.ascKeyPath,
                APP_STORE_CONNECT_API_KEY_ID: 'TEST123456',
                APP_STORE_CONNECT_API_ISSUER_ID: 'issuer-1',
                OUTPOST_IOS_ASC_API_BASE_URL: ascServer.baseUrl,
              }),
            },
          );
        } catch (err) {
          failed = true;
          stderr = String((err as { stderr?: string }).stderr ?? '');
        }

        expect(failed).toBe(true);
        expect(stderr).toMatch(/EXUpdatesRuntimeVersion|fingerprint/i);
        expect(fs.existsSync(path.join(sandbox.captureDir, 'export-called.txt'))).toBe(false);
        expect(ascServer.assignedCalls).toHaveLength(0);
      } finally {
        await ascServer.close();
      }
    });

    it('exports formal release builds with app-store-connect (without testFlightInternalTestingOnly) and assigns to Release Candidates', async () => {
      const sandbox = createIsolatedMobileSandbox({
        dogfoodOta: false,
        forceCrossPlatformShims: true,
      });
      const ascServer = await startStubAscServerForRelease('Release Candidates');

      try {
        const result = await execFileAsync(
          'bash',
          [sandbox.releaseScriptPath, '--channel', 'release', '--min-build-number', '40000101'],
          {
            encoding: 'utf8',
            env: buildSandboxEnv(sandbox, {
              APP_VARIANT: 'production',
              APPLE_TEAM_ID: MANIFEST_TEAM_ID,
              OUTPOST_MOBILE_VERSION: '1.2.0-rc.1',
              OUTPOST_MOBILE_DOGFOOD_OTA: '0',
              APPLE_DIST_CERT_P12_PATH: sandbox.p12Path,
              APPLE_DIST_CERT_P12_PASSWORD: 'test-password',
              APP_STORE_CONNECT_API_KEY_PATH: sandbox.ascKeyPath,
              APP_STORE_CONNECT_API_KEY_ID: 'TEST123456',
              APP_STORE_CONNECT_API_ISSUER_ID: 'issuer-1',
              OUTPOST_IOS_ASC_API_BASE_URL: ascServer.baseUrl,
            }),
          },
        );

        expect(result.stdout).toContain('channel=release');
        const exportPlist = parsePlistXml(
          fs.readFileSync(path.join(sandbox.captureDir, 'ExportOptions.plist'), 'utf8'),
        ) as Record<string, unknown>;
        expect(exportPlist.method).toBe('app-store-connect');
        expect(exportPlist.destination).toBe('upload');
        expect(exportPlist.testFlightInternalTestingOnly).toBeUndefined();

        expect(ascServer.assignedCalls).toHaveLength(1);
        expect(ascServer.assignedCalls[0]?.groupName).toBe('Release Candidates');
        expect(ascServer.assignedCalls[0]?.marketingVersion).toBe('1.2.0');
        // Release channel build numbers are odd and strictly greater than --min-build-number 40000101.
        const assignedBuildNum = Number(ascServer.assignedCalls[0]?.buildNumber);
        expect(assignedBuildNum).toBeGreaterThan(40000101);
        expect(assignedBuildNum % 2).toBe(1);
      } finally {
        await ascServer.close();
      }
    });

    it('rejects conflicting channel and OUTPOST_MOBILE_DOGFOOD_OTA combinations before prebuild', async () => {
      const sandbox = createIsolatedMobileSandbox({ dogfoodOta: false });

      const runExpectFail = async (args: string[], extraEnv: Record<string, string>) => {
        try {
          await execFileAsync('bash', [sandbox.releaseScriptPath, ...args], {
            encoding: 'utf8',
            env: buildSandboxEnv(sandbox, extraEnv),
          });
          return { failed: false, stderr: '' };
        } catch (err) {
          return {
            failed: true,
            stderr: String((err as { stderr?: string }).stderr ?? ''),
          };
        }
      };

      const releaseWithOta = await runExpectFail(['--channel', 'release', '--preflight-only'], {
        APP_VARIANT: 'production',
        OUTPOST_MOBILE_DOGFOOD_OTA: '1',
      });
      expect(releaseWithOta.failed).toBe(true);
      expect(releaseWithOta.stderr).toMatch(/release.*OUTPOST_MOBILE_DOGFOOD_OTA/i);

      const dogfoodWithoutOta = await runExpectFail(['--channel', 'dogfood', '--preflight-only'], {
        APP_VARIANT: 'production',
        OUTPOST_MOBILE_DOGFOOD_OTA: '0',
      });
      expect(dogfoodWithoutOta.failed).toBe(true);
      expect(dogfoodWithoutOta.stderr).toMatch(/dogfood.*OUTPOST_MOBILE_DOGFOOD_OTA=1/i);

      const dogfoodDev = await runExpectFail(['--channel', 'dogfood', '--preflight-only'], {
        APP_VARIANT: 'development',
        OUTPOST_MOBILE_DOGFOOD_OTA: '1',
      });
      expect(dogfoodDev.failed).toBe(true);
      expect(dogfoodDev.stderr).toMatch(/APP_VARIANT=production/i);

      // Live (DRY_RUN=0) dogfood upload without --expected-runtime-version must fail before prebuild.
      const liveDogfoodMissingFp = await runExpectFail(['--channel', 'dogfood'], {
        APP_VARIANT: 'production',
        OUTPOST_MOBILE_DOGFOOD_OTA: '1',
        OUTPOST_MOBILE_GIT_SHA: SAMPLE_GIT_SHA,
      });
      expect(liveDogfoodMissingFp.failed).toBe(true);
      expect(liveDogfoodMissingFp.stderr).toMatch(
        /live dogfood upload requires --expected-runtime-version/i,
      );

      // Strict per-channel TestFlight group allowlist rejects cross-channel or unknown groups.
      const dogfoodWrongGroup = await runExpectFail(
        ['--channel', 'dogfood', '--testflight-group', 'Release Candidates', '--preflight-only'],
        {
          APP_VARIANT: 'production',
          OUTPOST_MOBILE_DOGFOOD_OTA: '1',
          OUTPOST_MOBILE_GIT_SHA: SAMPLE_GIT_SHA,
        },
      );
      expect(dogfoodWrongGroup.failed).toBe(true);
      expect(dogfoodWrongGroup.stderr).toMatch(
        /TestFlight group "Release Candidates" is forbidden for channel "dogfood"/i,
      );

      const releaseWrongGroup = await runExpectFail(
        ['--channel', 'release', '--testflight-group', 'Dogfood', '--preflight-only'],
        {
          APP_VARIANT: 'production',
          OUTPOST_MOBILE_DOGFOOD_OTA: '0',
        },
      );
      expect(releaseWrongGroup.failed).toBe(true);
      expect(releaseWrongGroup.stderr).toMatch(
        /TestFlight group "Dogfood" is forbidden for channel "release"/i,
      );

      const releaseUnknownGroup = await runExpectFail(
        ['--channel', 'release', '--preflight-only'],
        {
          APP_VARIANT: 'production',
          OUTPOST_MOBILE_DOGFOOD_OTA: '0',
          OUTPOST_IOS_TESTFLIGHT_GROUP: 'External Beta',
        },
      );
      expect(releaseUnknownGroup.failed).toBe(true);
      expect(releaseUnknownGroup.stderr).toMatch(
        /TestFlight group "External Beta" is forbidden for channel "release"/i,
      );

      // Live (DRY_RUN=0) upload with APP_VARIANT=development must be rejected before prebuild.
      const liveDevUpload = await runExpectFail(['--channel', 'release'], {
        APP_VARIANT: 'development',
        OUTPOST_MOBILE_DOGFOOD_OTA: '0',
      });
      expect(liveDevUpload.failed).toBe(true);
      expect(liveDevUpload.stderr).toMatch(
        /refusing live TestFlight upload for APP_VARIANT="development"/i,
      );

      expect(fs.existsSync(path.join(sandbox.captureDir, 'prebuild-env.txt'))).toBe(false);
    });

    it('infers dogfood channel from OUTPOST_MOBILE_DOGFOOD_OTA=1 in --dry-run mode, keeps testFlightInternalTestingOnly=true, saves .ipa, and skips TestFlight assignment', async () => {
      const sandbox = createIsolatedMobileSandbox({
        dogfoodOta: true,
        archivedRuntimeFingerprint: SAMPLE_RUNTIME_FP,
      });
      const artifactDir = makeTempDir('outpost-ios-dryrun-out-');
      const ascServer = await startStubAscServerForRelease('Dogfood');

      try {
        const result = await execFileAsync(
          'bash',
          [sandbox.releaseScriptPath, '--dry-run', '--expected-runtime-version', SAMPLE_RUNTIME_FP],
          {
            encoding: 'utf8',
            env: buildSandboxEnv(sandbox, {
              APP_VARIANT: 'production',
              APPLE_TEAM_ID: MANIFEST_TEAM_ID,
              OUTPOST_MOBILE_VERSION: '0.1.0',
              OUTPOST_MOBILE_DOGFOOD_OTA: '1',
              OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG: '1',
              OUTPOST_MOBILE_OTA_CERT_PATH: TEST_CERT_PATH,
              OUTPOST_MOBILE_GIT_SHA: SAMPLE_GIT_SHA,
              APPLE_DIST_CERT_P12_PATH: sandbox.p12Path,
              APPLE_DIST_CERT_P12_PASSWORD: 'test-password',
              APP_STORE_CONNECT_API_KEY_PATH: sandbox.ascKeyPath,
              APP_STORE_CONNECT_API_KEY_ID: 'TEST123456',
              APP_STORE_CONNECT_API_ISSUER_ID: 'issuer-1',
              OUTPOST_IOS_ARTIFACT_DIR: artifactDir,
              OUTPOST_IOS_ASC_API_BASE_URL: ascServer.baseUrl,
            }),
          },
        );

        expect(result.stdout).toContain('channel=dogfood');
        expect(result.stdout).toContain('dry-run succeeded');
        expect(fs.existsSync(path.join(artifactDir, 'Outpost.ipa'))).toBe(true);

        const exportPlist = parsePlistXml(
          fs.readFileSync(path.join(sandbox.captureDir, 'ExportOptions.plist'), 'utf8'),
        ) as Record<string, unknown>;
        expect(exportPlist.method).toBe('app-store-connect');
        expect(exportPlist.destination).toBe('export');
        expect(exportPlist.testFlightInternalTestingOnly).toBe(true);
        expect(ascServer.assignedCalls).toHaveLength(0);
      } finally {
        await ascServer.close();
      }
    });
  });
});
