/** @jest-environment node */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import plugins from '../plugins/index.js';

const {
  ANDROID_BLOCKED_PERMISSIONS,
  ANDROID_REQUIRED_PERMISSIONS,
  loadIdentityManifest,
  resolveIdentity,
} = plugins;

const MOBILE_ROOT = path.resolve(__dirname, '..');
const RELEASE_ANDROID_SCRIPT = path.join(MOBILE_ROOT, 'scripts', 'release-android.sh');
const TEST_CERT_PEM = fs.readFileSync(
  path.join(MOBILE_ROOT, 'certs', 'test-certificate.pem'),
  'utf8',
);
const SAMPLE_FULL_SHA = '0123456789abcdef0123456789abcdef01234567';
const SAMPLE_FINGERPRINT = 'fedcba9876543210fedcba9876543210fedcba98';
const MISMATCHED_FINGERPRINT = '1111111111111111111111111111111111111111';

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildValidAndroidStringsXml(dogfoodOta: boolean): string {
  const channel = dogfoodOta ? 'dogfood' : 'release';
  const lines = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<resources>',
    '  <string name="app_name">Outpost</string>',
    `  <string name="outpost_build_channel" translatable="false">${channel}</string>`,
  ];
  if (dogfoodOta) {
    lines.push(
      `  <string name="outpost_native_git_sha" translatable="false">${SAMPLE_FULL_SHA}</string>`,
    );
    lines.push(
      '  <string name="expo_runtime_version" translatable="false">file:fingerprint</string>',
    );
  }
  lines.push('</resources>');
  return `${lines.join('\n')}\n`;
}

function buildValidAndroidManifestXml(options: { dogfoodOta: boolean; merged?: boolean }): string {
  const { dogfoodOta, merged = false } = options;
  const blockedRemovals = ANDROID_BLOCKED_PERMISSIONS.map(
    (perm: string) => `  <uses-permission android:name="${perm}" tools:node="remove" />`,
  ).join('\n');
  const requiredPerms = ANDROID_REQUIRED_PERMISSIONS.map(
    (perm: string) => `  <uses-permission android:name="${perm}" />`,
  ).join('\n');
  const metaDataTags = [
    `    <meta-data android:name="expo.modules.updates.ENABLED" android:value="${dogfoodOta ? 'true' : 'false'}" />`,
    `    <meta-data android:name="expo.modules.updates.EXPO_UPDATES_CHECK_ON_LAUNCH" android:value="${dogfoodOta ? 'ERROR_RECOVERY_ONLY' : 'NEVER'}" />`,
    '    <meta-data android:name="expo.modules.updates.EXPO_UPDATES_LAUNCH_WAIT_MS" android:value="0" />',
    '    <meta-data android:name="com.tumbleweedlabs.outpost.BUILD_CHANNEL" android:value="@string/outpost_build_channel" />',
  ];
  if (dogfoodOta) {
    metaDataTags.push(
      '    <meta-data android:name="expo.modules.updates.EXPO_UPDATE_URL" android:value="https://updates.outpost.tumbleweedlabs.com/api/manifest" />',
      `    <meta-data android:name="expo.modules.updates.CODE_SIGNING_CERTIFICATE" android:value="${escapeXmlAttr(TEST_CERT_PEM)}" />`,
      `    <meta-data android:name="expo.modules.updates.CODE_SIGNING_METADATA" android:value="${escapeXmlAttr(JSON.stringify({ keyid: 'main', alg: 'rsa-v1_5-sha256' }))}" />`,
      '    <meta-data android:name="expo.modules.updates.EXPO_RUNTIME_VERSION" android:value="@string/expo_runtime_version" />',
      '    <meta-data android:name="com.tumbleweedlabs.outpost.NATIVE_GIT_SHA" android:value="@string/outpost_native_git_sha" />',
    );
  }
  const importMimeFilters = ['text/calendar', 'text/vcard', 'text/x-vcard']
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
    .map(
      (scheme) => `      <intent-filter>
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="${scheme}" />
      </intent-filter>`,
    )
    .join('\n');
  const mergedExtras = merged
    ? `    <activity
      android:name="com.tumbleweedlabs.outpost.share.OutpostShareActivity"
      android:exported="true">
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
      <intent-filter>
        <action android:name="android.intent.action.SEND_MULTIPLE" />
        <category android:name="android.intent.category.DEFAULT" />
        <data android:mimeType="text/plain" />
        <data android:mimeType="image/*" />
        <data android:mimeType="video/*" />
        <data android:mimeType="text/calendar" />
        <data android:mimeType="text/vcard" />
        <data android:mimeType="text/x-vcard" />
        <data android:mimeType="*/*" />
      </intent-filter>
    </activity>
    <provider
      android:name="com.tumbleweedlabs.outpost.documents.OutpostDocumentsProvider"
      android:authorities="com.tumbleweedlabs.outpost.documents"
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
  xmlns:tools="http://schemas.android.com/tools"${merged ? ' package="com.tumbleweedlabs.outpost"' : ''}>
  <uses-permission android:name="android.permission.INTERNET" />
${requiredPerms}
${blockedRemovals}
  <application
    android:name=".MainApplication"
    android:allowBackup="false"
    android:gwpAsanMode="never"
    android:usesCleartextTraffic="false"
    android:networkSecurityConfig="@xml/network_security_config">
${metaDataTags.join('\n')}
    <activity android:name=".MainActivity" android:exported="true">
      <intent-filter>
        <action android:name="android.intent.action.MAIN" />
        <category android:name="android.intent.category.LAUNCHER" />
      </intent-filter>
      <intent-filter>
        <action android:name="android.intent.action.SENDTO" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="mailto" />
      </intent-filter>
      <intent-filter>
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="mailto" />
      </intent-filter>
${importMimeFilters}
${webcalFilters}
    </activity>
${mergedExtras}
    <service
      android:name="expo.modules.audio.service.AudioControlsService"
      android:foregroundServiceType="mediaPlayback"
      android:exported="false" />
    <service
      android:name="com.tumbleweedlabs.outpost.push.OutpostFirebaseMessagingService"
      android:exported="false">
      <intent-filter android:priority="0">
        <action android:name="com.google.firebase.MESSAGING_EVENT" />
      </intent-filter>
    </service>
  </application>
</manifest>
`;
}

function buildEmbeddedAppConfig(dogfoodOta: boolean): Record<string, unknown> {
  const manifest = loadIdentityManifest(path.join(MOBILE_ROOT, 'identity.manifest.json'));
  const identity = resolveIdentity(manifest, 'production', {});
  return {
    name: identity.displayName,
    slug: 'outpost',
    version: '0.1.0',
    scheme: identity.oauth.scheme,
    ios: { bundleIdentifier: identity.ios.bundleIdentifier },
    android: { package: identity.android.applicationId },
    extra: {
      outpostIdentity: identity,
      outpostBuild: dogfoodOta
        ? {
            gitSha: SAMPLE_FULL_SHA,
            channel: 'dogfood',
            dogfoodOtaEnabled: true,
          }
        : {
            channel: 'release',
            dogfoodOtaEnabled: false,
          },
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
  };
}

function makeTempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeCleanEnv(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: process.env.NODE_ENV ?? 'test',
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

describe('mobile/scripts/release-android.sh', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createComputeBuildNumberProbe(): { shimBin: string; logFile: string } {
    const tmp = makeTempDir('outpost-android-probe-');
    tempDirs.push(tmp);
    const shimBin = path.join(tmp, 'bin');
    fs.mkdirSync(shimBin, { recursive: true });
    const logFile = path.join(tmp, 'probe.json');
    const nodeShim = path.join(shimBin, 'node');
    fs.writeFileSync(
      nodeShim,
      `#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == *compute-build-number.mjs ]]; then
    ${JSON.stringify(process.execPath)} -e '
      const fs = require("node:fs");
      const [logPath, ...args] = process.argv.slice(1);
      fs.writeFileSync(logPath, JSON.stringify({
        args,
        env: {
          APP_VARIANT: process.env.APP_VARIANT ?? null,
          OUTPOST_MOBILE_DOGFOOD_OTA: process.env.OUTPOST_MOBILE_DOGFOOD_OTA ?? null,
          OUTPOST_MOBILE_BUILD_CHANNEL: process.env.OUTPOST_MOBILE_BUILD_CHANNEL ?? null,
          OUTPOST_MOBILE_GIT_SHA: process.env.OUTPOST_MOBILE_GIT_SHA ?? null,
        },
      }));
    ' ${JSON.stringify(logFile)} "$@"
    exit 99
  fi
done
exec ${JSON.stringify(process.execPath)} "$@"
`,
      { mode: 0o755 },
    );
    return { shimBin, logFile };
  }

  it('enforces the Google Play channel-to-track allowlist and rejects missing, forbidden, or mismatched pairs before build', () => {
    const { shimBin, logFile } = createComputeBuildNumberProbe();
    const run = (args: string[], envOverrides: Record<string, string | undefined>) => {
      if (fs.existsSync(logFile)) {
        fs.unlinkSync(logFile);
      }
      return spawnSync('bash', [RELEASE_ANDROID_SCRIPT, ...args], {
        encoding: 'utf8',
        env: makeCleanEnv({
          PATH: `${shimBin}:${process.env.PATH ?? ''}`,
          ...envOverrides,
        }),
      });
    };

    // Live formal release without any track MUST fail (never silently defaults to internal).
    const missingReleaseTrack = run([], {
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '0',
      OUTPOST_MOBILE_BUILD_CHANNEL: 'release',
    });
    expect(missingReleaseTrack.status).toBe(1);
    expect(missingReleaseTrack.stderr).toMatch(/GOOGLE_PLAY_TRACK|GOOGLE_PLAY_RELEASE_TRACK/i);
    expect(fs.existsSync(logFile)).toBe(false);

    // Live formal release with GOOGLE_PLAY_TRACK=qa-typo but missing GOOGLE_PLAY_RELEASE_TRACK MUST fail closed.
    const missingReleaseAllowlist = run([], {
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '0',
      OUTPOST_MOBILE_BUILD_CHANNEL: 'release',
      GOOGLE_PLAY_TRACK: 'qa-typo',
    });
    expect(missingReleaseAllowlist.status).toBe(1);
    expect(missingReleaseAllowlist.stderr).toMatch(/GOOGLE_PLAY_RELEASE_TRACK|allowlist/i);
    expect(fs.existsSync(logFile)).toBe(false);

    // Dry-run formal release with GOOGLE_PLAY_TRACK=qa-typo and no GOOGLE_PLAY_RELEASE_TRACK MUST also fail closed.
    const dryRunMissingAllowlist = run(['--dry-run'], {
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '0',
      OUTPOST_MOBILE_BUILD_CHANNEL: 'release',
      GOOGLE_PLAY_TRACK: 'qa-typo',
    });
    expect(dryRunMissingAllowlist.status).toBe(1);
    expect(dryRunMissingAllowlist.stderr).toMatch(/allowlist/i);
    expect(fs.existsSync(logFile)).toBe(false);

    // Form-factor prefixed tracks (wear:production, automotive:internal, tv:beta) MUST fail.
    for (const prefixedTrack of ['wear:production', 'automotive:internal', 'tv:beta']) {
      const res = run(['--dry-run'], {
        APP_VARIANT: 'production',
        OUTPOST_MOBILE_DOGFOOD_OTA: '0',
        OUTPOST_MOBILE_BUILD_CHANNEL: 'release',
        GOOGLE_PLAY_TRACK: prefixedTrack,
        GOOGLE_PLAY_RELEASE_TRACK: prefixedTrack,
      });
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/form-factor|:/i);
      expect(fs.existsSync(logFile)).toBe(false);
    }

    // Formal release -> internal MUST fail even in --dry-run / --preflight-only.
    const releaseInternal = run(['--preflight-only', '--skip-prebuild'], {
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '0',
      OUTPOST_MOBILE_BUILD_CHANNEL: 'release',
      GOOGLE_PLAY_TRACK: 'internal',
    });
    expect(releaseInternal.status).toBe(1);
    expect(releaseInternal.stderr).toMatch(/internal/i);
    expect(fs.existsSync(logFile)).toBe(false);

    // Formal release -> production MUST fail.
    const releaseProduction = run(['--dry-run'], {
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '0',
      OUTPOST_MOBILE_BUILD_CHANNEL: 'release',
      GOOGLE_PLAY_TRACK: 'production',
    });
    expect(releaseProduction.status).toBe(1);
    expect(releaseProduction.stderr).toMatch(/production/i);
    expect(fs.existsSync(logFile)).toBe(false);

    // Formal release -> beta (open testing) MUST fail.
    const releaseBeta = run(['--dry-run'], {
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '0',
      GOOGLE_PLAY_TRACK: 'beta',
    });
    expect(releaseBeta.status).toBe(1);
    expect(releaseBeta.stderr).toMatch(/beta/i);
    expect(fs.existsSync(logFile)).toBe(false);

    // Formal release track mismatch against GOOGLE_PLAY_RELEASE_TRACK allowlist MUST fail.
    const releaseMismatch = run(['--dry-run'], {
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '0',
      OUTPOST_MOBILE_BUILD_CHANNEL: 'release',
      GOOGLE_PLAY_TRACK: 'alpha',
      GOOGLE_PLAY_RELEASE_TRACK: 'release-candidates',
    });
    expect(releaseMismatch.status).toBe(1);
    expect(releaseMismatch.stderr).toMatch(/allowlist/i);
    expect(fs.existsSync(logFile)).toBe(false);

    // Dogfood -> alpha MUST fail even in --dry-run.
    const dogfoodAlpha = run(['--dry-run'], {
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '1',
      OUTPOST_MOBILE_BUILD_CHANNEL: 'dogfood',
      OUTPOST_MOBILE_GIT_SHA: SAMPLE_FULL_SHA,
      GOOGLE_PLAY_TRACK: 'alpha',
    });
    expect(dogfoodAlpha.status).toBe(1);
    expect(dogfoodAlpha.stderr).toMatch(/dogfood/i);
    expect(fs.existsSync(logFile)).toBe(false);

    // Live dogfood upload with missing GOOGLE_PLAY_TRACK MUST fail and never fall back to GOOGLE_PLAY_RELEASE_TRACK.
    const dogfoodMissingTrack = run([], {
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '1',
      OUTPOST_MOBILE_BUILD_CHANNEL: 'dogfood',
      OUTPOST_MOBILE_GIT_SHA: SAMPLE_FULL_SHA,
      OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION: SAMPLE_FINGERPRINT,
      GOOGLE_PLAY_RELEASE_TRACK: 'alpha',
    });
    expect(dogfoodMissingTrack.status).toBe(1);
    expect(dogfoodMissingTrack.stderr).toMatch(/GOOGLE_PLAY_TRACK|track/i);
    expect(fs.existsSync(logFile)).toBe(false);

    // Live dogfood upload with missing OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION MUST fail fast (no silent self-comparison).
    const dogfoodMissingExpectedFingerprint = run([], {
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '1',
      OUTPOST_MOBILE_BUILD_CHANNEL: 'dogfood',
      OUTPOST_MOBILE_GIT_SHA: SAMPLE_FULL_SHA,
      GOOGLE_PLAY_TRACK: 'internal',
    });
    expect(dogfoodMissingExpectedFingerprint.status).toBe(1);
    expect(dogfoodMissingExpectedFingerprint.stderr).toMatch(
      /OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION/i,
    );
    expect(fs.existsSync(logFile)).toBe(false);

    // Live upload on development variant MUST fail.
    const devLiveUpload = run([], {
      APP_VARIANT: 'development',
      GOOGLE_PLAY_TRACK: 'internal',
    });
    expect(devLiveUpload.status).toBe(1);
    expect(devLiveUpload.stderr).toMatch(/development/i);
    expect(fs.existsSync(logFile)).toBe(false);
  });

  it('rejects conflicting channel, dogfood OTA, git SHA, and expected runtime version env vars', () => {
    const { shimBin, logFile } = createComputeBuildNumberProbe();
    const run = (args: string[], envOverrides: Record<string, string | undefined>) => {
      if (fs.existsSync(logFile)) {
        fs.unlinkSync(logFile);
      }
      return spawnSync('bash', [RELEASE_ANDROID_SCRIPT, ...args], {
        encoding: 'utf8',
        env: makeCleanEnv({
          PATH: `${shimBin}:${process.env.PATH ?? ''}`,
          ...envOverrides,
        }),
      });
    };

    expect(
      run(['--dry-run'], {
        APP_VARIANT: 'production',
        OUTPOST_MOBILE_DOGFOOD_OTA: '0',
        OUTPOST_MOBILE_BUILD_CHANNEL: 'dogfood',
      }).status,
    ).toBe(1);

    expect(
      run(['--dry-run'], {
        APP_VARIANT: 'production',
        OUTPOST_MOBILE_DOGFOOD_OTA: '1',
        OUTPOST_MOBILE_BUILD_CHANNEL: 'release',
        OUTPOST_MOBILE_GIT_SHA: SAMPLE_FULL_SHA,
      }).status,
    ).toBe(1);

    expect(
      run(['--dry-run'], {
        APP_VARIANT: 'development',
        OUTPOST_MOBILE_DOGFOOD_OTA: '1',
        OUTPOST_MOBILE_GIT_SHA: SAMPLE_FULL_SHA,
      }).status,
    ).toBe(1);

    expect(
      run(['--dry-run'], {
        APP_VARIANT: 'production',
        OUTPOST_MOBILE_DOGFOOD_OTA: '1',
        OUTPOST_MOBILE_GIT_SHA: 'short12',
      }).status,
    ).toBe(1);

    expect(
      run(['--dry-run'], {
        APP_VARIANT: 'production',
        OUTPOST_MOBILE_DOGFOOD_OTA: '0',
        OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION: SAMPLE_FINGERPRINT,
      }).status,
    ).toBe(1);

    expect(
      run(['--dry-run'], {
        APP_VARIANT: 'production',
        OUTPOST_MOBILE_DOGFOOD_OTA: '1',
        OUTPOST_MOBILE_GIT_SHA: SAMPLE_FULL_SHA,
        OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION: 'not-a-40-char-hex-hash',
      }).status,
    ).toBe(1);
  });

  it('passes --channel and --min-build-number to compute-build-number.mjs and exports consistent build env', () => {
    const { shimBin, logFile } = createComputeBuildNumberProbe();
    const runProbe = (args: string[], envOverrides: Record<string, string | undefined>) => {
      if (fs.existsSync(logFile)) {
        fs.unlinkSync(logFile);
      }
      const res = spawnSync('bash', [RELEASE_ANDROID_SCRIPT, ...args], {
        encoding: 'utf8',
        env: makeCleanEnv({
          PATH: `${shimBin}:${process.env.PATH ?? ''}`,
          ...envOverrides,
        }),
      });
      expect(res.status).toBe(99);
      return JSON.parse(fs.readFileSync(logFile, 'utf8')) as {
        args: string[];
        env: Record<string, string | null>;
      };
    };

    const releaseProbe = runProbe(['--dry-run'], {
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '0',
      GOOGLE_PLAY_RELEASE_TRACK: 'alpha',
      OUTPOST_MOBILE_MIN_BUILD_NUMBER: '40000100',
    });
    expect(releaseProbe.args.slice(1)).toEqual([
      '--channel',
      'release',
      '--min-build-number',
      '40000100',
    ]);
    expect(releaseProbe.env).toEqual({
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '0',
      OUTPOST_MOBILE_BUILD_CHANNEL: 'release',
      OUTPOST_MOBILE_GIT_SHA: null,
    });

    const dogfoodProbe = runProbe(['--dry-run'], {
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '1',
      OUTPOST_MOBILE_GIT_SHA: SAMPLE_FULL_SHA,
      GOOGLE_PLAY_TRACK: 'internal',
      OUTPOST_MOBILE_MIN_BUILD_NUMBER: '40000200',
    });
    expect(dogfoodProbe.args.slice(1)).toEqual([
      '--channel',
      'dogfood',
      '--min-build-number',
      '40000200',
    ]);
    expect(dogfoodProbe.env).toEqual({
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '1',
      OUTPOST_MOBILE_BUILD_CHANNEL: 'dogfood',
      OUTPOST_MOBILE_GIT_SHA: SAMPLE_FULL_SHA,
    });

    // Preserve preflight-only child-process behavior when Play track env vars are unset.
    const preflightDefault = runProbe(['--preflight-only', '--skip-prebuild'], {});
    expect(preflightDefault.env.APP_VARIANT).toBe('production');
    expect(preflightDefault.env.OUTPOST_MOBILE_BUILD_CHANNEL).toBe('release');

    const preflightDev = runProbe(['--preflight-only', '--skip-prebuild'], {
      APP_VARIANT: 'development',
    });
    expect(preflightDev.env.APP_VARIANT).toBe('development');
    expect(preflightDev.env.OUTPOST_MOBILE_BUILD_CHANNEL).toBe('development');
  });

  function createPipelineSandbox(options: {
    dogfoodOta: boolean;
    aabFingerprint?: string | null;
    computedFingerprintOutput?: string;
  }) {
    const tmp = makeTempDir('outpost-android-pipeline-');
    tempDirs.push(tmp);
    const sandboxMobile = path.join(tmp, 'mobile');
    const sandboxScripts = path.join(sandboxMobile, 'scripts');
    const shimBin = path.join(tmp, 'bin');
    fs.mkdirSync(sandboxScripts, { recursive: true });
    fs.mkdirSync(shimBin, { recursive: true });

    for (const rel of [
      'plugins',
      'modules',
      'certs',
      'node_modules',
      'identity.manifest.json',
      'package.json',
      'fingerprint.config.js',
      'native-compat.json',
    ]) {
      fs.symlinkSync(path.join(MOBILE_ROOT, rel), path.join(sandboxMobile, rel));
    }
    for (const scriptName of [
      'release-android.sh',
      'compute-build-number.mjs',
      'check-prebuilt-manifest.mjs',
      'upload-google-play.mjs',
      'compute-fingerprint.mjs',
    ]) {
      fs.copyFileSync(
        path.join(MOBILE_ROOT, 'scripts', scriptName),
        path.join(sandboxScripts, scriptName),
      );
    }

    const googleServicesPath = path.join(tmp, 'google-services.json');
    fs.writeFileSync(
      googleServicesPath,
      JSON.stringify({
        project_info: { project_id: 'outpost-test' },
        client: [
          {
            client_info: {
              android_client_info: { package_name: 'com.tumbleweedlabs.outpost' },
            },
          },
        ],
      }),
      'utf8',
    );
    const keystorePath = path.join(tmp, 'upload.p12');
    fs.writeFileSync(keystorePath, 'fake-upload-keystore');
    const serviceAccountPath = path.join(tmp, 'play-sa.json');
    fs.writeFileSync(serviceAccountPath, '{}');

    const prebuildEnvLog = path.join(tmp, 'prebuild-env.json');
    const gradleEnvLog = path.join(tmp, 'gradle-env.json');
    const uploadCallLog = path.join(tmp, 'upload-call.json');
    const fingerprintCallLog = path.join(tmp, 'fingerprint-call.json');

    const prebuildManifestXml = buildValidAndroidManifestXml({
      dogfoodOta: options.dogfoodOta,
      merged: false,
    });
    const mergedManifestXml = buildValidAndroidManifestXml({
      dogfoodOta: options.dogfoodOta,
      merged: true,
    });
    const stringsXml = buildValidAndroidStringsXml(options.dogfoodOta);
    const embeddedAppConfigJson = JSON.stringify(buildEmbeddedAppConfig(options.dogfoodOta));

    const fixturesPath = path.join(tmp, 'fixtures.json');
    fs.writeFileSync(
      fixturesPath,
      JSON.stringify({
        prebuildManifestXml,
        mergedManifestXml,
        stringsXml,
        embeddedAppConfigJson,
        aabFingerprint: options.aabFingerprint ?? null,
        googleServicesJson: fs.readFileSync(googleServicesPath, 'utf8'),
      }),
      'utf8',
    );

    const recordEnvScript = path.join(tmp, 'record-env.cjs');
    fs.writeFileSync(
      recordEnvScript,
      `const fs = require('node:fs');
const [outPath] = process.argv.slice(2);
fs.writeFileSync(outPath, JSON.stringify({
  APP_VARIANT: process.env.APP_VARIANT ?? null,
  OUTPOST_MOBILE_DOGFOOD_OTA: process.env.OUTPOST_MOBILE_DOGFOOD_OTA ?? null,
  OUTPOST_MOBILE_BUILD_CHANNEL: process.env.OUTPOST_MOBILE_BUILD_CHANNEL ?? null,
  OUTPOST_MOBILE_GIT_SHA: process.env.OUTPOST_MOBILE_GIT_SHA ?? null,
  OUTPOST_MOBILE_OTA_CERT_PATH: process.env.OUTPOST_MOBILE_OTA_CERT_PATH ?? null,
  OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG: process.env.OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG ?? null,
}));
`,
      'utf8',
    );

    const writePrebuildScript = path.join(tmp, 'write-prebuild.cjs');
    fs.writeFileSync(
      writePrebuildScript,
      `const fs = require('node:fs');
const path = require('node:path');
const [fixturesPath] = process.argv.slice(2);
const fixtures = JSON.parse(fs.readFileSync(fixturesPath, 'utf8'));
const androidDir = path.join(process.cwd(), 'android');
fs.mkdirSync(path.join(androidDir, 'app', 'src', 'main', 'res', 'values'), { recursive: true });
fs.writeFileSync(
  path.join(androidDir, 'build.gradle'),
  "buildscript { dependencies { classpath 'com.google.gms:google-services:4.4.2' } }\\n",
);
fs.writeFileSync(
  path.join(androidDir, 'app', 'build.gradle'),
  'apply plugin: "com.google.gms.google-services"\\nandroid {\\n  defaultConfig {\\n    versionCode 1\\n    versionName "0.1.0"\\n  }\\n}\\n',
);
fs.writeFileSync(path.join(androidDir, 'app', 'google-services.json'), fixtures.googleServicesJson);
fs.writeFileSync(
  path.join(androidDir, 'app', 'src', 'main', 'AndroidManifest.xml'),
  fixtures.prebuildManifestXml,
);
fs.writeFileSync(
  path.join(androidDir, 'app', 'src', 'main', 'res', 'values', 'strings.xml'),
  fixtures.stringsXml,
);
`,
      'utf8',
    );

    const writeGradleOutputsScript = path.join(tmp, 'write-gradle-outputs.cjs');
    fs.writeFileSync(
      writeGradleOutputsScript,
      `const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

function writeStoredZip(destPath, entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.from(content, 'utf8');
    const crc = zlib.crc32(dataBuf) >>> 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralSize = centralParts.reduce((sum, buf) => sum + buf.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(destPath, Buffer.concat([...localParts, ...centralParts, eocd]));
}

const [fixturesPath] = process.argv.slice(2);
const fixtures = JSON.parse(fs.readFileSync(fixturesPath, 'utf8'));
const mergedDir = path.join(
  process.cwd(),
  'app/build/intermediates/merged_manifests/release/processReleaseMainManifest',
);
const bundleDir = path.join(process.cwd(), 'app/build/outputs/bundle/release');
fs.mkdirSync(mergedDir, { recursive: true });
fs.mkdirSync(bundleDir, { recursive: true });
fs.writeFileSync(path.join(mergedDir, 'AndroidManifest.xml'), fixtures.mergedManifestXml);
const entries = [['base/assets/app.config', fixtures.embeddedAppConfigJson]];
if (fixtures.aabFingerprint !== null) {
  entries.push(['base/assets/fingerprint', fixtures.aabFingerprint]);
}
writeStoredZip(path.join(bundleDir, 'app-release.aab'), entries);
`,
      'utf8',
    );

    // Fake `npx` handles `expo prebuild --platform android --clean` inside sandboxMobile.
    fs.writeFileSync(
      path.join(shimBin, 'npx'),
      `#!/usr/bin/env bash
set -euo pipefail
${JSON.stringify(process.execPath)} ${JSON.stringify(recordEnvScript)} ${JSON.stringify(prebuildEnvLog)}
${JSON.stringify(process.execPath)} ${JSON.stringify(writePrebuildScript)} ${JSON.stringify(fixturesPath)}
cat > "$PWD/android/gradlew" <<'GRADLE_EOF'
#!/usr/bin/env bash
set -euo pipefail
${JSON.stringify(process.execPath)} ${JSON.stringify(recordEnvScript)} ${JSON.stringify(gradleEnvLog)}
${JSON.stringify(process.execPath)} ${JSON.stringify(writeGradleOutputsScript)} ${JSON.stringify(fixturesPath)}
GRADLE_EOF
chmod +x "$PWD/android/gradlew"
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      path.join(shimBin, 'keytool'),
      `#!/usr/bin/env bash
echo "Owner: CN=Outpost Play Upload Key"
`,
      { mode: 0o755 },
    );

    const interceptFingerprintBlock = options.computedFingerprintOutput
      ? `
if [[ "\${1:-}" == *compute-fingerprint.mjs ]]; then
  ${JSON.stringify(process.execPath)} -e '
    const fs = require("node:fs");
    fs.writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)));
  ' ${JSON.stringify(fingerprintCallLog)} "$@"
  printf '%s\\n' ${JSON.stringify(options.computedFingerprintOutput)}
  exit 0
fi
`
      : '';

    fs.writeFileSync(
      path.join(shimBin, 'node'),
      `#!/usr/bin/env bash
set -euo pipefail
${interceptFingerprintBlock}
if [[ "\${1:-}" == *upload-google-play.mjs ]]; then
  is_validate=0
  for arg in "$@"; do
    if [[ "$arg" == "--validate-only" ]]; then
      is_validate=1
    fi
  done
  if ((is_validate == 0)); then
    ${JSON.stringify(process.execPath)} -e '
      const fs = require("node:fs");
      fs.writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)));
    ' ${JSON.stringify(uploadCallLog)} "$@"
    exit 0
  fi
fi
exec ${JSON.stringify(process.execPath)} "$@"
`,
      { mode: 0o755 },
    );

    return {
      sandboxScript: path.join(sandboxScripts, 'release-android.sh'),
      shimBin,
      googleServicesPath,
      keystorePath,
      serviceAccountPath,
      prebuildEnvLog,
      gradleEnvLog,
      uploadCallLog,
      fingerprintCallLog,
    };
  }

  it('keeps OUTPOST_MOBILE_* consistent across prebuild and Gradle, verifies non-dogfood .aab, and uploads formal releases to the configured Closed Testing RC track with draft status passthrough', () => {
    const sandbox = createPipelineSandbox({
      dogfoodOta: false,
      aabFingerprint: null,
    });
    const res = spawnSync('bash', [sandbox.sandboxScript, '--skip-unit-tests'], {
      encoding: 'utf8',
      env: makeCleanEnv({
        PATH: `${sandbox.shimBin}:${process.env.PATH ?? ''}`,
        APP_VARIANT: 'production',
        OUTPOST_MOBILE_DOGFOOD_OTA: '0',
        OUTPOST_MOBILE_BUILD_CHANNEL: 'release',
        OUTPOST_MOBILE_MIN_BUILD_NUMBER: '40000100',
        OUTPOST_GOOGLE_SERVICES_FILE: sandbox.googleServicesPath,
        ANDROID_UPLOAD_KEYSTORE_PATH: sandbox.keystorePath,
        ANDROID_UPLOAD_KEY_ALIAS: 'upload',
        ANDROID_UPLOAD_STORE_PASSWORD: 'store-password',
        ANDROID_UPLOAD_KEY_PASSWORD: 'key-password',
        GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH: sandbox.serviceAccountPath,
        GOOGLE_PLAY_RELEASE_TRACK: 'release-candidates',
        GOOGLE_PLAY_RELEASE_STATUS: 'draft',
      }),
    });

    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);

    const prebuildEnv = JSON.parse(fs.readFileSync(sandbox.prebuildEnvLog, 'utf8'));
    const gradleEnv = JSON.parse(fs.readFileSync(sandbox.gradleEnvLog, 'utf8'));
    expect(gradleEnv).toEqual(prebuildEnv);
    expect(gradleEnv.OUTPOST_MOBILE_DOGFOOD_OTA).toBe('0');
    expect(gradleEnv.OUTPOST_MOBILE_BUILD_CHANNEL).toBe('release');

    const uploadArgs = JSON.parse(fs.readFileSync(sandbox.uploadCallLog, 'utf8')) as string[];
    expect(uploadArgs).toEqual(
      expect.arrayContaining([
        '--channel',
        'release',
        '--track',
        'release-candidates',
        '--allowed-release-track',
        'release-candidates',
        '--release-status',
        'draft',
        '--package-name',
        'com.tumbleweedlabs.outpost',
      ]),
    );
    const versionCodeIdx = uploadArgs.indexOf('--expected-version-code');
    expect(versionCodeIdx).toBeGreaterThan(-1);
    const versionCode = Number(uploadArgs[versionCodeIdx + 1]);
    expect(versionCode).toBeGreaterThan(40_000_100);
    expect(versionCode % 2).toBe(1);
  });

  it('aborts upload when a non-dogfood .aab leaks base/assets/fingerprint', () => {
    const sandbox = createPipelineSandbox({
      dogfoodOta: false,
      aabFingerprint: SAMPLE_FINGERPRINT,
    });
    const res = spawnSync('bash', [sandbox.sandboxScript, '--skip-unit-tests'], {
      encoding: 'utf8',
      env: makeCleanEnv({
        PATH: `${sandbox.shimBin}:${process.env.PATH ?? ''}`,
        APP_VARIANT: 'production',
        OUTPOST_MOBILE_DOGFOOD_OTA: '0',
        OUTPOST_GOOGLE_SERVICES_FILE: sandbox.googleServicesPath,
        ANDROID_UPLOAD_KEYSTORE_PATH: sandbox.keystorePath,
        ANDROID_UPLOAD_KEY_ALIAS: 'upload',
        ANDROID_UPLOAD_STORE_PASSWORD: 'store-password',
        ANDROID_UPLOAD_KEY_PASSWORD: 'key-password',
        GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH: sandbox.serviceAccountPath,
        GOOGLE_PLAY_TRACK: 'alpha',
        GOOGLE_PLAY_RELEASE_TRACK: 'alpha',
      }),
    });

    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/fingerprint/i);
    expect(fs.existsSync(sandbox.uploadCallLog)).toBe(false);
  });

  it('verifies archived native runtime fingerprint parity on dogfood .aab before uploading to internal track', () => {
    const sandbox = createPipelineSandbox({
      dogfoodOta: true,
      aabFingerprint: SAMPLE_FINGERPRINT,
    });
    const res = spawnSync('bash', [sandbox.sandboxScript, '--skip-unit-tests'], {
      encoding: 'utf8',
      env: makeCleanEnv({
        PATH: `${sandbox.shimBin}:${process.env.PATH ?? ''}`,
        APP_VARIANT: 'production',
        OUTPOST_MOBILE_DOGFOOD_OTA: '1',
        OUTPOST_MOBILE_BUILD_CHANNEL: 'dogfood',
        OUTPOST_MOBILE_GIT_SHA: SAMPLE_FULL_SHA,
        OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG: '1',
        OUTPOST_MOBILE_OTA_CERT_PATH: './certs/test-certificate.pem',
        OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION: SAMPLE_FINGERPRINT,
        OUTPOST_MOBILE_MIN_BUILD_NUMBER: '40000200',
        OUTPOST_GOOGLE_SERVICES_FILE: sandbox.googleServicesPath,
        ANDROID_UPLOAD_KEYSTORE_PATH: sandbox.keystorePath,
        ANDROID_UPLOAD_KEY_ALIAS: 'upload',
        ANDROID_UPLOAD_STORE_PASSWORD: 'store-password',
        ANDROID_UPLOAD_KEY_PASSWORD: 'key-password',
        GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH: sandbox.serviceAccountPath,
        GOOGLE_PLAY_TRACK: 'internal',
        GOOGLE_PLAY_RELEASE_STATUS: 'completed',
      }),
    });

    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);

    const prebuildEnv = JSON.parse(fs.readFileSync(sandbox.prebuildEnvLog, 'utf8'));
    const gradleEnv = JSON.parse(fs.readFileSync(sandbox.gradleEnvLog, 'utf8'));
    expect(gradleEnv).toEqual(prebuildEnv);
    expect(gradleEnv).toEqual({
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '1',
      OUTPOST_MOBILE_BUILD_CHANNEL: 'dogfood',
      OUTPOST_MOBILE_GIT_SHA: SAMPLE_FULL_SHA,
      OUTPOST_MOBILE_OTA_CERT_PATH: './certs/test-certificate.pem',
      OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG: '1',
    });

    const uploadArgs = JSON.parse(fs.readFileSync(sandbox.uploadCallLog, 'utf8')) as string[];
    expect(uploadArgs).toEqual(
      expect.arrayContaining([
        '--channel',
        'dogfood',
        '--track',
        'internal',
        '--release-status',
        'completed',
      ]),
    );
    expect(uploadArgs).not.toContain('--allowed-release-track');
    const versionCodeIdx = uploadArgs.indexOf('--expected-version-code');
    const versionCode = Number(uploadArgs[versionCodeIdx + 1]);
    expect(versionCode).toBeGreaterThan(40_000_200);
    expect(versionCode % 2).toBe(0);
  });

  it('aborts dogfood upload before calling Play uploader when archived .aab fingerprint mismatches expected runtime version', () => {
    const sandbox = createPipelineSandbox({
      dogfoodOta: true,
      aabFingerprint: MISMATCHED_FINGERPRINT,
    });
    const res = spawnSync('bash', [sandbox.sandboxScript, '--skip-unit-tests'], {
      encoding: 'utf8',
      env: makeCleanEnv({
        PATH: `${sandbox.shimBin}:${process.env.PATH ?? ''}`,
        APP_VARIANT: 'production',
        OUTPOST_MOBILE_DOGFOOD_OTA: '1',
        OUTPOST_MOBILE_GIT_SHA: SAMPLE_FULL_SHA,
        OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG: '1',
        OUTPOST_MOBILE_OTA_CERT_PATH: './certs/test-certificate.pem',
        OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION: SAMPLE_FINGERPRINT,
        OUTPOST_GOOGLE_SERVICES_FILE: sandbox.googleServicesPath,
        ANDROID_UPLOAD_KEYSTORE_PATH: sandbox.keystorePath,
        ANDROID_UPLOAD_KEY_ALIAS: 'upload',
        ANDROID_UPLOAD_STORE_PASSWORD: 'store-password',
        ANDROID_UPLOAD_KEY_PASSWORD: 'key-password',
        GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_PATH: sandbox.serviceAccountPath,
        GOOGLE_PLAY_TRACK: 'internal',
      }),
    });

    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/fingerprint|runtimeVersion/i);
    expect(fs.existsSync(sandbox.uploadCallLog)).toBe(false);
  });

  it('computes expected Android fingerprint via compute-fingerprint.mjs when OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION is unset on dogfood builds', () => {
    const sandbox = createPipelineSandbox({
      dogfoodOta: true,
      aabFingerprint: SAMPLE_FINGERPRINT,
      computedFingerprintOutput: SAMPLE_FINGERPRINT,
    });
    const res = spawnSync('bash', [sandbox.sandboxScript, '--skip-unit-tests', '--dry-run'], {
      encoding: 'utf8',
      env: makeCleanEnv({
        PATH: `${sandbox.shimBin}:${process.env.PATH ?? ''}`,
        APP_VARIANT: 'production',
        OUTPOST_MOBILE_DOGFOOD_OTA: '1',
        OUTPOST_MOBILE_GIT_SHA: SAMPLE_FULL_SHA,
        OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG: '1',
        OUTPOST_MOBILE_OTA_CERT_PATH: './certs/test-certificate.pem',
        OUTPOST_GOOGLE_SERVICES_FILE: sandbox.googleServicesPath,
        ANDROID_UPLOAD_KEYSTORE_PATH: sandbox.keystorePath,
        ANDROID_UPLOAD_KEY_ALIAS: 'upload',
        ANDROID_UPLOAD_STORE_PASSWORD: 'store-password',
        ANDROID_UPLOAD_KEY_PASSWORD: 'key-password',
        GOOGLE_PLAY_TRACK: 'internal',
      }),
    });

    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    const fpArgs = JSON.parse(fs.readFileSync(sandbox.fingerprintCallLog, 'utf8')) as string[];
    expect(fpArgs.slice(1)).toEqual(['--platform', 'android', '--profile', 'dogfood']);
    expect(fs.existsSync(sandbox.uploadCallLog)).toBe(false);
  });
});
