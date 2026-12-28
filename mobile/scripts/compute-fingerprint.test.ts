/** @jest-environment node */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  computeFingerprints,
  computePlatformFingerprint,
  loadNativeCompatMarker,
} from './compute-fingerprint.mjs';

const MOBILE_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(MOBILE_ROOT, '..');
const SCRIPT_PATH = path.resolve(__dirname, 'compute-fingerprint.mjs');

const SHA_A = '1111111111111111111111111111111111111111';
const SHA_B = '2222222222222222222222222222222222222222';

const DOGFOOD_TEST_ENV: Readonly<Record<string, string>> = {
  APP_VARIANT: 'production',
  OUTPOST_MOBILE_DOGFOOD_OTA: '1',
  OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG: '1',
  OUTPOST_MOBILE_OTA_CERT_PATH: './certs/test-certificate.pem',
  OUTPOST_MOBILE_GIT_SHA: SHA_A,
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

/**
 * Creates an isolated mobile project copy in a temporary directory with
 * symlinked `node_modules` and `../packages` so `@expo/fingerprint` and
 * `expo-updates` run against real files without touching the repo tree.
 */
function createIsolatedMobileFixture(): string {
  const parent = makeTempDir('outpost-fp-fixture-');
  fs.symlinkSync(path.join(REPO_ROOT, 'packages'), path.join(parent, 'packages'), 'dir');

  const mobileDir = path.join(parent, 'mobile');
  fs.mkdirSync(mobileDir, { recursive: true });

  const copyEntries = [
    'app.config.ts',
    'fingerprint.config.js',
    'identity.manifest.json',
    'native-compat.json',
    'package.json',
    'tsconfig.json',
    'babel.config.js',
    'metro.config.js',
    'assets',
    'certs',
    'plugins',
    'modules',
  ];
  for (const entry of copyEntries) {
    const src = path.join(MOBILE_ROOT, entry);
    const dest = path.join(mobileDir, entry);
    fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
  }

  // Minimal src/ file for JS/TS mutation stability checks.
  fs.mkdirSync(path.join(mobileDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(mobileDir, 'src', 'sample.ts'), 'export const value = 1;\n');

  fs.symlinkSync(
    path.join(MOBILE_ROOT, 'node_modules'),
    path.join(mobileDir, 'node_modules'),
    'dir',
  );

  return mobileDir;
}

/**
 * Generates a second valid self-signed RSA code-signing PEM certificate
 * (X.509v3 with digitalSignature + codeSigning EKU) for rotation tests.
 */
function generateAlternateCodeSigningCertPem(tempDir: string): string {
  const keyPath = path.join(tempDir, 'alt-key.pem');
  const certPath = path.join(tempDir, 'alt-cert.pem');
  const extPath = path.join(tempDir, 'alt-ext.cnf');
  fs.writeFileSync(
    extPath,
    [
      '[req]',
      'distinguished_name = dn',
      'x509_extensions = v3_ext',
      'prompt = no',
      '[dn]',
      'CN = Outpost Mobile OTA Alternate Test Fixture (NOT FOR PRODUCTION)',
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
  const pem = fs.readFileSync(certPath, 'utf8');
  // Sanity-check it parses cleanly via Node crypto too.
  expect(new crypto.X509Certificate(pem).subject).toContain('Alternate Test Fixture');
  return pem;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('mobile/scripts/compute-fingerprint.mjs & shared fingerprint.config.js', () => {
  jest.setTimeout(60_000);

  it('loads and validates the committed mobile/native-compat.json marker', () => {
    const marker = loadNativeCompatMarker(MOBILE_ROOT);
    expect(marker.schemaVersion).toBe(1);
    expect(Number.isInteger(marker.nativeCompatVersion)).toBe(true);
    expect(marker.nativeCompatVersion).toBeGreaterThanOrEqual(1);

    const badDir = makeTempDir('outpost-bad-compat-');
    expect(() => loadNativeCompatMarker(badDir)).toThrow(/native-compat\.json/i);

    fs.writeFileSync(
      path.join(badDir, 'native-compat.json'),
      JSON.stringify({ schemaVersion: 1, nativeCompatVersion: 0 }),
    );
    expect(() => loadNativeCompatMarker(badDir)).toThrow(/nativeCompatVersion/i);
  });

  it('matches expo-updates native build resolveRuntimeVersionAsync identically on iOS and Android', async () => {
    const resolverPath = path.join(
      MOBILE_ROOT,
      'node_modules/expo-updates/utils/build/resolveRuntimeVersionAsync.js',
    );
    const childEnv = {
      ...process.env,
      ...DOGFOOD_TEST_ENV,
    };

    for (const platform of ['ios', 'android'] as const) {
      const ciResult = await computePlatformFingerprint({
        mobileRoot: MOBILE_ROOT,
        platform,
        env: DOGFOOD_TEST_ENV,
      });

      const expoProc = spawnSync(
        process.execPath,
        [
          '-e',
          `const { resolveRuntimeVersionAsync } = require(process.argv[1]);
           resolveRuntimeVersionAsync(process.argv[2], process.argv[3], {}, {})
             .then((res) => process.stdout.write(String(res.runtimeVersion ?? '')))
             .catch((err) => { console.error(err); process.exit(1); });`,
          resolverPath,
          MOBILE_ROOT,
          platform,
        ],
        { encoding: 'utf8', env: childEnv },
      );

      expect(expoProc.status).toBe(0);
      expect(ciResult.hash).toMatch(/^[0-9a-f]{40}$/);
      expect(expoProc.stdout.trim()).toBe(ciResult.hash);
    }
  });

  it('stays stable across pure JS/TS edits, OUTPOST_MOBILE_GIT_SHA changes, and prebuilt ios/android directories', async () => {
    const fixtureDir = createIsolatedMobileFixture();

    const baseIos = await computePlatformFingerprint({
      mobileRoot: fixtureDir,
      platform: 'ios',
      env: { ...DOGFOOD_TEST_ENV, OUTPOST_MOBILE_GIT_SHA: SHA_A },
    });
    const baseAndroid = await computePlatformFingerprint({
      mobileRoot: fixtureDir,
      platform: 'android',
      env: { ...DOGFOOD_TEST_ENV, OUTPOST_MOBILE_GIT_SHA: SHA_A },
    });

    // Different commit SHA must produce the exact same fingerprint (extra.outpostBuild excluded).
    const shaBIos = await computePlatformFingerprint({
      mobileRoot: fixtureDir,
      platform: 'ios',
      env: { ...DOGFOOD_TEST_ENV, OUTPOST_MOBILE_GIT_SHA: SHA_B },
    });
    const shaBAndroid = await computePlatformFingerprint({
      mobileRoot: fixtureDir,
      platform: 'android',
      env: { ...DOGFOOD_TEST_ENV, OUTPOST_MOBILE_GIT_SHA: SHA_B },
    });
    expect(shaBIos.hash).toBe(baseIos.hash);
    expect(shaBAndroid.hash).toBe(baseAndroid.hash);

    // Pure JS/TS edit must not change the native fingerprint.
    fs.writeFileSync(
      path.join(fixtureDir, 'src', 'sample.ts'),
      'export const value = 2;\nexport const banner = "updated";\n',
    );
    const afterJsIos = await computePlatformFingerprint({
      mobileRoot: fixtureDir,
      platform: 'ios',
      env: { ...DOGFOOD_TEST_ENV, OUTPOST_MOBILE_GIT_SHA: SHA_B },
    });
    const afterJsAndroid = await computePlatformFingerprint({
      mobileRoot: fixtureDir,
      platform: 'android',
      env: { ...DOGFOOD_TEST_ENV, OUTPOST_MOBILE_GIT_SHA: SHA_B },
    });
    expect(afterJsIos.hash).toBe(baseIos.hash);
    expect(afterJsAndroid.hash).toBe(baseAndroid.hash);

    // Prebuilt ios/ and android/ output directories must be ignored identically before and after prebuild.
    fs.mkdirSync(path.join(fixtureDir, 'ios', 'Outpost'), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, 'ios', 'Outpost', 'Info.plist'), '<plist/>');
    fs.mkdirSync(path.join(fixtureDir, 'android', 'app'), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, 'android', 'app', 'build.gradle'), '// prebuilt');

    const afterPrebuiltIos = await computePlatformFingerprint({
      mobileRoot: fixtureDir,
      platform: 'ios',
      env: { ...DOGFOOD_TEST_ENV, OUTPOST_MOBILE_GIT_SHA: SHA_B },
    });
    const afterPrebuiltAndroid = await computePlatformFingerprint({
      mobileRoot: fixtureDir,
      platform: 'android',
      env: { ...DOGFOOD_TEST_ENV, OUTPOST_MOBILE_GIT_SHA: SHA_B },
    });
    expect(afterPrebuiltIos.hash).toBe(baseIos.hash);
    expect(afterPrebuiltAndroid.hash).toBe(baseAndroid.hash);
  });

  it('invalidates on native-compat marker, signing cert, native provenance module, shared Swift, local plugin, entitlement flag, and identity changes', async () => {
    const fixtureDir = createIsolatedMobileFixture();
    const base = await computeFingerprints({
      mobileRoot: fixtureDir,
      platform: 'all',
      env: DOGFOOD_TEST_ENV,
    });
    const baseIosHash = base.platforms.ios!.hash;
    const baseAndroidHash = base.platforms.android!.hash;

    // 1. Entitlement flag change (extra.outpostIdentity.entitlements)
    const withMailClient = await computePlatformFingerprint({
      mobileRoot: fixtureDir,
      platform: 'ios',
      env: { ...DOGFOOD_TEST_ENV, OUTPOST_ENABLE_IOS_MAIL_CLIENT: '1' },
    });
    expect(withMailClient.hash).not.toBe(baseIosHash);

    // 2. Native-compat marker bump invalidates both iOS and Android
    const compatPath = path.join(fixtureDir, 'native-compat.json');
    const origCompat = fs.readFileSync(compatPath, 'utf8');
    fs.writeFileSync(
      compatPath,
      JSON.stringify({ schemaVersion: 1, nativeCompatVersion: 2 }, null, 2) + '\n',
    );
    const afterCompat = await computeFingerprints({
      mobileRoot: fixtureDir,
      platform: 'all',
      env: DOGFOOD_TEST_ENV,
    });
    expect(afterCompat.platforms.ios!.hash).not.toBe(baseIosHash);
    expect(afterCompat.platforms.android!.hash).not.toBe(baseAndroidHash);
    fs.writeFileSync(compatPath, origCompat);

    // 3. In-place code-signing certificate rotation (same path, new PEM contents)
    const certPath = path.join(fixtureDir, 'certs', 'test-certificate.pem');
    const origCert = fs.readFileSync(certPath, 'utf8');
    const altCertPem = generateAlternateCodeSigningCertPem(makeTempDir('outpost-alt-cert-'));
    fs.writeFileSync(certPath, altCertPem);
    const afterCert = await computeFingerprints({
      mobileRoot: fixtureDir,
      platform: 'all',
      env: DOGFOOD_TEST_ENV,
    });
    expect(afterCert.platforms.ios!.hash).not.toBe(baseIosHash);
    expect(afterCert.platforms.android!.hash).not.toBe(baseAndroidHash);
    fs.writeFileSync(certPath, origCert);

    // 4. Native provenance module Swift + Kotlin edits
    const provSwiftPath = path.join(
      fixtureDir,
      'modules',
      'outpost-build-provenance',
      'ios',
      'Expo',
      'OutpostBuildProvenanceModule.swift',
    );
    const origProvSwift = fs.readFileSync(provSwiftPath, 'utf8');
    fs.writeFileSync(provSwiftPath, `${origProvSwift}\n// native bump\n`);
    const afterProvIos = await computePlatformFingerprint({
      mobileRoot: fixtureDir,
      platform: 'ios',
      env: DOGFOOD_TEST_ENV,
    });
    expect(afterProvIos.hash).not.toBe(baseIosHash);
    fs.writeFileSync(provSwiftPath, origProvSwift);

    const provKtPath = path.join(
      fixtureDir,
      'modules',
      'outpost-build-provenance',
      'android',
      'src',
      'main',
      'java',
      'com',
      'tumbleweedlabs',
      'outpost',
      'buildprovenance',
      'OutpostBuildProvenanceModule.kt',
    );
    const origProvKt = fs.readFileSync(provKtPath, 'utf8');
    fs.writeFileSync(provKtPath, `${origProvKt}\n// native bump\n`);
    const afterProvAndroid = await computePlatformFingerprint({
      mobileRoot: fixtureDir,
      platform: 'android',
      env: DOGFOOD_TEST_ENV,
    });
    expect(afterProvAndroid.hash).not.toBe(baseAndroidHash);
    fs.writeFileSync(provKtPath, origProvKt);

    // 5. Shared Swift sources not in expo-modules-autolinking (modules/outpost-share/ios)
    const shareSwiftPath = path.join(
      fixtureDir,
      'modules',
      'outpost-share',
      'ios',
      'ShareExtension',
      'ShareViewController.swift',
    );
    const origShareSwift = fs.readFileSync(shareSwiftPath, 'utf8');
    fs.writeFileSync(shareSwiftPath, `${origShareSwift}\n// share swift bump\n`);
    const afterShareSwift = await computePlatformFingerprint({
      mobileRoot: fixtureDir,
      platform: 'ios',
      env: DOGFOOD_TEST_ENV,
    });
    expect(afterShareSwift.hash).not.toBe(baseIosHash);
    fs.writeFileSync(shareSwiftPath, origShareSwift);

    // 6. Local Expo config plugin change
    const pluginPath = path.join(fixtureDir, 'plugins', 'with-android-gwp-asan.js');
    const origPlugin = fs.readFileSync(pluginPath, 'utf8');
    fs.writeFileSync(pluginPath, `${origPlugin}\n// plugin bump\n`);
    const afterPlugin = await computePlatformFingerprint({
      mobileRoot: fixtureDir,
      platform: 'android',
      env: DOGFOOD_TEST_ENV,
    });
    expect(afterPlugin.hash).not.toBe(baseAndroidHash);
    fs.writeFileSync(pluginPath, origPlugin);

    // 7. Identity manifest change
    const manifestPath = path.join(fixtureDir, 'identity.manifest.json');
    const origManifest = fs.readFileSync(manifestPath, 'utf8');
    const parsedManifest = JSON.parse(origManifest);
    parsedManifest.variants.production.displayName = 'Outpost Next';
    fs.writeFileSync(manifestPath, JSON.stringify(parsedManifest, null, 2) + '\n');
    const afterIdentity = await computePlatformFingerprint({
      mobileRoot: fixtureDir,
      platform: 'ios',
      env: DOGFOOD_TEST_ENV,
    });
    expect(afterIdentity.hash).not.toBe(baseIosHash);
    fs.writeFileSync(manifestPath, origManifest);
  });

  it('supports CLI output in raw and JSON modes and rejects invalid arguments', () => {
    const cliEnv = {
      ...process.env,
      ...DOGFOOD_TEST_ENV,
    };

    const iosRaw = spawnSync(process.execPath, [SCRIPT_PATH, '--platform', 'ios'], {
      encoding: 'utf8',
      env: cliEnv,
    });
    expect(iosRaw.status).toBe(0);
    const iosHash = iosRaw.stdout.trim();
    expect(iosHash).toMatch(/^[0-9a-f]{40}$/);

    const allJson = spawnSync(process.execPath, [SCRIPT_PATH, '--platform', 'all', '--json'], {
      encoding: 'utf8',
      env: cliEnv,
    });
    expect(allJson.status).toBe(0);
    const parsed = JSON.parse(allJson.stdout) as {
      nativeCompatVersion: number;
      platforms: { ios: { hash: string }; android: { hash: string } };
    };
    expect(parsed.nativeCompatVersion).toBeGreaterThanOrEqual(1);
    expect(parsed.platforms.ios.hash).toBe(iosHash);
    expect(parsed.platforms.android.hash).toMatch(/^[0-9a-f]{40}$/);

    const badArg = spawnSync(process.execPath, [SCRIPT_PATH, '--platform', 'web'], {
      encoding: 'utf8',
      env: cliEnv,
    });
    expect(badArg.status).toBe(2);
    expect(badArg.stderr).toMatch(/platform/i);
  });
});
