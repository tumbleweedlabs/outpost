/** @jest-environment node */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  withPlugins,
  type AndroidConfig,
  type AndroidManifest,
  type ExportedConfig,
} from '@expo/config-plugins';

import appConfig from '../app.config';
import {
  ANDROID_BUILD_CHANNEL_META_KEY,
  ANDROID_BUILD_CHANNEL_STRING_NAME,
  ANDROID_NATIVE_GIT_SHA_META_KEY,
  ANDROID_NATIVE_GIT_SHA_STRING_NAME,
  DEFAULT_DOGFOOD_UPDATES_URL,
  DOGFOOD_CODE_SIGNING_METADATA,
  IOS_BUILD_CHANNEL_PLIST_KEY,
  IOS_NATIVE_GIT_SHA_PLIST_KEY,
  applyAndroidBuildProvenanceManifest,
  applyAndroidBuildProvenanceStrings,
  applyIosBuildProvenanceInfoPlist,
  resolveDogfoodOtaConfig,
  resolveNativeBuildProvenance,
  validateCodeSigningCertificatePem,
} from './index';

const MOBILE_ROOT = path.resolve(__dirname, '..');
const TEST_CERT_REL = './certs/test-certificate.pem';
const TEST_CERT_PEM = fs.readFileSync(path.join(MOBILE_ROOT, TEST_CERT_REL), 'utf8');
const FULL_TEST_GIT_SHA = '0012345abcdef0123456789abcdef0123456789a';

const MANAGED_ENV_KEYS = [
  'APP_VARIANT',
  'OUTPOST_MOBILE_DOGFOOD_OTA',
  'OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG',
  'OUTPOST_MOBILE_UPDATES_URL',
  'OUTPOST_MOBILE_OTA_CERT_PATH',
  'OUTPOST_MOBILE_GIT_SHA',
  'OUTPOST_MOBILE_BUILD_CHANNEL',
] as const;

function withEnv<T>(
  overrides: Partial<Record<(typeof MANAGED_ENV_KEYS)[number], string | undefined>>,
  fn: () => T,
): T {
  const saved: Partial<Record<(typeof MANAGED_ENV_KEYS)[number], string | undefined>> = {};
  for (const key of MANAGED_ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      process.env[key] = value;
    }
  }
  try {
    return fn();
  } finally {
    for (const key of MANAGED_ENV_KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  }
}

function evaluateAppConfigWithPlugins(): ExportedConfig {
  const rawConfig = appConfig({
    config: {},
    projectRoot: MOBILE_ROOT,
    staticConfigPath: null,
    packageJsonPath: path.join(MOBILE_ROOT, 'package.json'),
  }) as ExportedConfig;
  return withPlugins(
    {
      ...rawConfig,
      _internal: { ...rawConfig._internal, projectRoot: MOBILE_ROOT },
    },
    (rawConfig.plugins ?? []) as Parameters<typeof withPlugins>[1],
  ) as ExportedConfig;
}

function createEmptyAndroidManifest(): AndroidManifest {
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

function createEmptyStringsXml(): AndroidConfig.Resources.ResourceXML {
  return {
    resources: {
      string: [],
    },
  };
}

function findAndroidMetaData(androidManifest: AndroidManifest, name: string): string | undefined {
  const entries = androidManifest.manifest.application?.[0]?.['meta-data'] ?? [];
  const match = entries.find((item) => item.$['android:name'] === name);
  return match?.$['android:value'];
}

function findAndroidString(
  stringsXml: AndroidConfig.Resources.ResourceXML,
  name: string,
): string | undefined {
  const entries = stringsXml.resources.string ?? [];
  const match = entries.find((item) => item.$.name === name);
  return match?._;
}

function generateOpenSslCert(
  tmpDir: string,
  name: string,
  args: readonly string[],
): { certPath: string; keyPath: string; certPem: string; keyPem: string } {
  const certPath = path.join(tmpDir, `${name}.pem`);
  const keyPath = path.join(tmpDir, `${name}.key`);
  execFileSync(
    'openssl',
    ['req', '-x509', '-nodes', '-keyout', keyPath, '-out', certPath, ...args],
    { stdio: 'pipe' },
  );
  return {
    certPath,
    keyPath,
    certPem: fs.readFileSync(certPath, 'utf8'),
    keyPem: fs.readFileSync(keyPath, 'utf8'),
  };
}

describe('Dogfood OTA gating and native build provenance plugin', () => {
  it('defaults OUTPOST_MOBILE_DOGFOOD_OTA off in production with zero update URL, certificate, or runtimeVersion', async () => {
    const exp = withEnv({ APP_VARIANT: 'production' }, () => evaluateAppConfigWithPlugins());

    expect(exp.updates).toEqual({
      enabled: false,
      checkAutomatically: 'NEVER',
    });
    expect(exp.runtimeVersion).toBeUndefined();
    expect(exp.extra?.outpostBuild).toEqual({
      channel: 'release',
      dogfoodOtaEnabled: false,
    });

    const iosRequest = {
      projectRoot: MOBILE_ROOT,
      platformProjectRoot: path.join(MOBILE_ROOT, 'ios'),
      projectName: 'Outpost',
      platform: 'ios' as const,
      modName: 'expoPlist',
      introspect: false,
    };
    const expoPlistRes = await exp.mods!.ios!.expoPlist!({
      ...exp,
      modRequest: iosRequest,
      modResults: {},
      modRawConfig: exp,
    });
    expect(expoPlistRes.modResults.EXUpdatesEnabled).toBe(false);
    expect(expoPlistRes.modResults.EXUpdatesCheckOnLaunch).toBe('NEVER');
    expect(expoPlistRes.modResults.EXUpdatesURL).toBeUndefined();
    expect(expoPlistRes.modResults.EXUpdatesCodeSigningCertificate).toBeUndefined();
    expect(expoPlistRes.modResults.EXUpdatesCodeSigningMetadata).toBeUndefined();
    expect(expoPlistRes.modResults.EXUpdatesRuntimeVersion).toBeUndefined();

    const infoPlistRes = await exp.mods!.ios!.infoPlist!({
      ...exp,
      modRequest: { ...iosRequest, modName: 'infoPlist' },
      modResults: {},
      modRawConfig: exp,
    });
    expect(infoPlistRes.modResults[IOS_BUILD_CHANNEL_PLIST_KEY]).toBe('release');
    expect(infoPlistRes.modResults[IOS_NATIVE_GIT_SHA_PLIST_KEY]).toBeUndefined();

    const androidRequest = {
      projectRoot: MOBILE_ROOT,
      platformProjectRoot: path.join(MOBILE_ROOT, 'android'),
      projectName: 'Outpost',
      platform: 'android' as const,
      modName: 'manifest',
      introspect: false,
    };
    const manifestRes = await exp.mods!.android!.manifest!({
      ...exp,
      modRequest: androidRequest,
      modResults: createEmptyAndroidManifest(),
      modRawConfig: exp,
    });
    expect(findAndroidMetaData(manifestRes.modResults, 'expo.modules.updates.ENABLED')).toBe(
      'false',
    );
    expect(
      findAndroidMetaData(
        manifestRes.modResults,
        'expo.modules.updates.EXPO_UPDATES_CHECK_ON_LAUNCH',
      ),
    ).toBe('NEVER');
    expect(
      findAndroidMetaData(manifestRes.modResults, 'expo.modules.updates.EXPO_UPDATE_URL'),
    ).toBeUndefined();
    expect(
      findAndroidMetaData(manifestRes.modResults, 'expo.modules.updates.CODE_SIGNING_CERTIFICATE'),
    ).toBeUndefined();
    expect(
      findAndroidMetaData(manifestRes.modResults, 'expo.modules.updates.CODE_SIGNING_METADATA'),
    ).toBeUndefined();
    expect(
      findAndroidMetaData(manifestRes.modResults, 'expo.modules.updates.EXPO_RUNTIME_VERSION'),
    ).toBeUndefined();
    expect(findAndroidMetaData(manifestRes.modResults, ANDROID_BUILD_CHANNEL_META_KEY)).toBe(
      `@string/${ANDROID_BUILD_CHANNEL_STRING_NAME}`,
    );
    expect(
      findAndroidMetaData(manifestRes.modResults, ANDROID_NATIVE_GIT_SHA_META_KEY),
    ).toBeUndefined();

    const stringsRes = await exp.mods!.android!.strings!({
      ...exp,
      modRequest: { ...androidRequest, modName: 'strings' },
      modResults: createEmptyStringsXml(),
      modRawConfig: exp,
    });
    expect(findAndroidString(stringsRes.modResults, ANDROID_BUILD_CHANNEL_STRING_NAME)).toBe(
      'release',
    );
    expect(
      findAndroidString(stringsRes.modResults, ANDROID_NATIVE_GIT_SHA_STRING_NAME),
    ).toBeUndefined();
    expect(findAndroidString(stringsRes.modResults, 'expo_runtime_version')).toBeUndefined();
  });

  it('enables signed dogfood OTA and injects native build provenance when OUTPOST_MOBILE_DOGFOOD_OTA=1 on APP_VARIANT=production', async () => {
    const exp = withEnv(
      {
        APP_VARIANT: 'production',
        OUTPOST_MOBILE_DOGFOOD_OTA: '1',
        OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG: '1',
        OUTPOST_MOBILE_OTA_CERT_PATH: TEST_CERT_REL,
        OUTPOST_MOBILE_GIT_SHA: FULL_TEST_GIT_SHA.toUpperCase(),
      },
      () => evaluateAppConfigWithPlugins(),
    );

    expect(exp.updates).toEqual({
      enabled: true,
      url: DEFAULT_DOGFOOD_UPDATES_URL,
      checkAutomatically: 'ON_ERROR_RECOVERY',
      fallbackToCacheTimeout: 0,
      codeSigningCertificate: TEST_CERT_REL,
      codeSigningMetadata: DOGFOOD_CODE_SIGNING_METADATA,
    });
    expect(exp.runtimeVersion).toEqual({ policy: 'fingerprint' });
    expect(exp.extra?.outpostBuild).toEqual({
      gitSha: FULL_TEST_GIT_SHA,
      channel: 'dogfood',
      dogfoodOtaEnabled: true,
    });

    const iosRequest = {
      projectRoot: MOBILE_ROOT,
      platformProjectRoot: path.join(MOBILE_ROOT, 'ios'),
      projectName: 'Outpost',
      platform: 'ios' as const,
      modName: 'expoPlist',
      introspect: false,
    };
    const expoPlistRes = await exp.mods!.ios!.expoPlist!({
      ...exp,
      modRequest: iosRequest,
      modResults: {},
      modRawConfig: exp,
    });
    expect(expoPlistRes.modResults.EXUpdatesEnabled).toBe(true);
    expect(expoPlistRes.modResults.EXUpdatesCheckOnLaunch).toBe('ERROR_RECOVERY_ONLY');
    expect(expoPlistRes.modResults.EXUpdatesLaunchWaitMs).toBe(0);
    expect(expoPlistRes.modResults.EXUpdatesURL).toBe(DEFAULT_DOGFOOD_UPDATES_URL);
    expect(expoPlistRes.modResults.EXUpdatesCodeSigningCertificate).toBe(TEST_CERT_PEM);
    expect(expoPlistRes.modResults.EXUpdatesCodeSigningMetadata).toEqual(
      DOGFOOD_CODE_SIGNING_METADATA,
    );
    expect(expoPlistRes.modResults.EXUpdatesRuntimeVersion).toBe('file:fingerprint');

    const infoPlistRes = await exp.mods!.ios!.infoPlist!({
      ...exp,
      modRequest: { ...iosRequest, modName: 'infoPlist' },
      modResults: {},
      modRawConfig: exp,
    });
    expect(infoPlistRes.modResults[IOS_BUILD_CHANNEL_PLIST_KEY]).toBe('dogfood');
    expect(infoPlistRes.modResults[IOS_NATIVE_GIT_SHA_PLIST_KEY]).toBe(FULL_TEST_GIT_SHA);

    const androidRequest = {
      projectRoot: MOBILE_ROOT,
      platformProjectRoot: path.join(MOBILE_ROOT, 'android'),
      projectName: 'Outpost',
      platform: 'android' as const,
      modName: 'manifest',
      introspect: false,
    };
    const manifestRes = await exp.mods!.android!.manifest!({
      ...exp,
      modRequest: androidRequest,
      modResults: createEmptyAndroidManifest(),
      modRawConfig: exp,
    });
    expect(findAndroidMetaData(manifestRes.modResults, 'expo.modules.updates.ENABLED')).toBe(
      'true',
    );
    expect(
      findAndroidMetaData(
        manifestRes.modResults,
        'expo.modules.updates.EXPO_UPDATES_CHECK_ON_LAUNCH',
      ),
    ).toBe('ERROR_RECOVERY_ONLY');
    expect(
      findAndroidMetaData(
        manifestRes.modResults,
        'expo.modules.updates.EXPO_UPDATES_LAUNCH_WAIT_MS',
      ),
    ).toBe('0');
    expect(
      findAndroidMetaData(manifestRes.modResults, 'expo.modules.updates.EXPO_UPDATE_URL'),
    ).toBe(DEFAULT_DOGFOOD_UPDATES_URL);
    expect(
      findAndroidMetaData(manifestRes.modResults, 'expo.modules.updates.CODE_SIGNING_CERTIFICATE'),
    ).toBe(TEST_CERT_PEM);
    expect(
      findAndroidMetaData(manifestRes.modResults, 'expo.modules.updates.CODE_SIGNING_METADATA'),
    ).toBe(JSON.stringify(DOGFOOD_CODE_SIGNING_METADATA));
    expect(
      findAndroidMetaData(manifestRes.modResults, 'expo.modules.updates.EXPO_RUNTIME_VERSION'),
    ).toBe('@string/expo_runtime_version');
    expect(findAndroidMetaData(manifestRes.modResults, ANDROID_BUILD_CHANNEL_META_KEY)).toBe(
      `@string/${ANDROID_BUILD_CHANNEL_STRING_NAME}`,
    );
    expect(findAndroidMetaData(manifestRes.modResults, ANDROID_NATIVE_GIT_SHA_META_KEY)).toBe(
      `@string/${ANDROID_NATIVE_GIT_SHA_STRING_NAME}`,
    );

    const stringsRes = await exp.mods!.android!.strings!({
      ...exp,
      modRequest: { ...androidRequest, modName: 'strings' },
      modResults: createEmptyStringsXml(),
      modRawConfig: exp,
    });
    expect(findAndroidString(stringsRes.modResults, ANDROID_BUILD_CHANNEL_STRING_NAME)).toBe(
      'dogfood',
    );
    expect(findAndroidString(stringsRes.modResults, ANDROID_NATIVE_GIT_SHA_STRING_NAME)).toBe(
      FULL_TEST_GIT_SHA,
    );
    expect(findAndroidString(stringsRes.modResults, 'expo_runtime_version')).toBe(
      'file:fingerprint',
    );
  });

  it('hard-fails when OUTPOST_MOBILE_DOGFOOD_OTA=1 is combined with APP_VARIANT=development or unset APP_VARIANT', () => {
    expect(() =>
      withEnv(
        {
          APP_VARIANT: 'development',
          OUTPOST_MOBILE_DOGFOOD_OTA: '1',
          OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG: '1',
          OUTPOST_MOBILE_OTA_CERT_PATH: TEST_CERT_REL,
          OUTPOST_MOBILE_GIT_SHA: FULL_TEST_GIT_SHA,
        },
        () => evaluateAppConfigWithPlugins(),
      ),
    ).toThrow(/OUTPOST_MOBILE_DOGFOOD_OTA.*APP_VARIANT=production/i);

    expect(() =>
      withEnv(
        {
          OUTPOST_MOBILE_DOGFOOD_OTA: '1',
          OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG: '1',
          OUTPOST_MOBILE_OTA_CERT_PATH: TEST_CERT_REL,
          OUTPOST_MOBILE_GIT_SHA: FULL_TEST_GIT_SHA,
        },
        () => evaluateAppConfigWithPlugins(),
      ),
    ).toThrow(/OUTPOST_MOBILE_DOGFOOD_OTA.*APP_VARIANT=production/i);
  });

  it('refuses test cert paths, test-subject certs, and non-default URLs without OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG=1', () => {
    expect(() =>
      resolveDogfoodOtaConfig({
        variant: 'production',
        projectRoot: MOBILE_ROOT,
        env: {
          OUTPOST_MOBILE_DOGFOOD_OTA: '1',
          OUTPOST_MOBILE_OTA_CERT_PATH: TEST_CERT_REL,
        },
      }),
    ).toThrow(/OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG=1/);

    expect(() =>
      resolveDogfoodOtaConfig({
        variant: 'production',
        projectRoot: MOBILE_ROOT,
        env: {
          OUTPOST_MOBILE_DOGFOOD_OTA: '1',
          OUTPOST_MOBILE_UPDATES_URL: 'https://staging.example.com/api/manifest',
        },
      }),
    ).toThrow(/OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG=1/);

    // Even if someone drops the test cert at the default ./certs/certificate.pem path,
    // its "NOT FOR PRODUCTION" subject is refused unless OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG=1.
    const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-test-cert-guard-'));
    try {
      fs.mkdirSync(path.join(tmpProject, 'certs'), { recursive: true });
      fs.writeFileSync(path.join(tmpProject, 'certs', 'certificate.pem'), TEST_CERT_PEM, 'utf8');
      expect(() =>
        resolveDogfoodOtaConfig({
          variant: 'production',
          projectRoot: tmpProject,
          env: { OUTPOST_MOBILE_DOGFOOD_OTA: '1' },
        }),
      ).toThrow(/OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG=1/);
    } finally {
      fs.rmSync(tmpProject, { recursive: true, force: true });
    }
  });

  it('rejects PEM files with PRIVATE KEY blocks, extra PEM blocks/junk, EC keys, CA:TRUE, expired dates, or missing Expo code-signing usages', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-cert-validation-'));
    try {
      const valid = generateOpenSslCert(tmpDir, 'valid', [
        '-newkey',
        'rsa:2048',
        '-days',
        '30',
        '-subj',
        '/CN=Outpost Valid Test',
        '-addext',
        'basicConstraints=critical,CA:FALSE',
        '-addext',
        'keyUsage=critical,digitalSignature',
        '-addext',
        'extendedKeyUsage=critical,codeSigning',
      ]);
      expect(() => validateCodeSigningCertificatePem(valid.certPem, valid.certPath)).not.toThrow();

      // Combined PRIVATE KEY + CERTIFICATE must be rejected so private keys never leak into binaries.
      expect(() =>
        validateCodeSigningCertificatePem(`${valid.keyPem}\n${valid.certPem}`, 'combined.pem'),
      ).toThrow(/PRIVATE KEY/);

      // Trailing junk or multiple PEM blocks must be rejected.
      expect(() =>
        validateCodeSigningCertificatePem(`${valid.certPem}\nextra trailing junk`, 'junk.pem'),
      ).toThrow(/strictly one PEM CERTIFICATE/);
      expect(() =>
        validateCodeSigningCertificatePem(`${valid.certPem}\n${valid.certPem}`, 'double.pem'),
      ).toThrow(/strictly one PEM CERTIFICATE/);

      // Expired / not-yet-valid window must be rejected.
      expect(() =>
        validateCodeSigningCertificatePem(valid.certPem, valid.certPath, {
          now: new Date('2099-01-01T00:00:00Z'),
        }),
      ).toThrow(/validity window/);

      // EC (non-RSA) certificate must be rejected.
      const ecCert = generateOpenSslCert(tmpDir, 'ec', [
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-days',
        '30',
        '-subj',
        '/CN=Outpost EC Test',
        '-addext',
        'basicConstraints=critical,CA:FALSE',
        '-addext',
        'keyUsage=critical,digitalSignature',
        '-addext',
        'extendedKeyUsage=critical,codeSigning',
      ]);
      expect(() => validateCodeSigningCertificatePem(ecCert.certPem, ecCert.certPath)).toThrow(
        /RSA public key/,
      );

      // CA:TRUE certificate must be rejected.
      const caCert = generateOpenSslCert(tmpDir, 'ca', [
        '-newkey',
        'rsa:2048',
        '-days',
        '30',
        '-subj',
        '/CN=Outpost CA Test',
        '-addext',
        'basicConstraints=critical,CA:TRUE',
        '-addext',
        'keyUsage=critical,digitalSignature,keyCertSign',
        '-addext',
        'extendedKeyUsage=critical,codeSigning',
      ]);
      expect(() => validateCodeSigningCertificatePem(caCert.certPem, caCert.certPath)).toThrow(
        /CA:TRUE/,
      );

      // Missing digitalSignature Key Usage must be rejected.
      const noDigitalSig = generateOpenSslCert(tmpDir, 'no-digsig', [
        '-newkey',
        'rsa:2048',
        '-days',
        '30',
        '-subj',
        '/CN=Outpost No DigSig',
        '-addext',
        'basicConstraints=critical,CA:FALSE',
        '-addext',
        'keyUsage=critical,keyEncipherment',
        '-addext',
        'extendedKeyUsage=critical,codeSigning',
      ]);
      expect(() =>
        validateCodeSigningCertificatePem(noDigitalSig.certPem, noDigitalSig.certPath),
      ).toThrow(/digitalSignature/);

      // Missing codeSigning Extended Key Usage must be rejected.
      const noCodeSigning = generateOpenSslCert(tmpDir, 'no-eku', [
        '-newkey',
        'rsa:2048',
        '-days',
        '30',
        '-subj',
        '/CN=Outpost No EKU',
        '-addext',
        'basicConstraints=critical,CA:FALSE',
        '-addext',
        'keyUsage=critical,digitalSignature',
        '-addext',
        'extendedKeyUsage=critical,serverAuth',
      ]);
      expect(() =>
        validateCodeSigningCertificatePem(noCodeSigning.certPem, noCodeSigning.certPath),
      ).toThrow(/codeSigning/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects non-HTTPS updates URLs, non-binary OTA flags, missing/short dogfood SHAs, and mismatched build channels', () => {
    expect(() =>
      resolveDogfoodOtaConfig({
        variant: 'production',
        projectRoot: MOBILE_ROOT,
        env: {
          OUTPOST_MOBILE_DOGFOOD_OTA: '1',
          OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG: '1',
          OUTPOST_MOBILE_OTA_CERT_PATH: TEST_CERT_REL,
          OUTPOST_MOBILE_UPDATES_URL: 'http://updates.outpost.tumbleweedlabs.com/api/manifest',
        },
      }),
    ).toThrow(/HTTPS/i);

    expect(() =>
      resolveDogfoodOtaConfig({
        variant: 'production',
        projectRoot: MOBILE_ROOT,
        env: {
          OUTPOST_MOBILE_DOGFOOD_OTA: '1',
          OUTPOST_MOBILE_ALLOW_TEST_OTA_CONFIG: '1',
          OUTPOST_MOBILE_OTA_CERT_PATH: './certs/does-not-exist.pem',
        },
      }),
    ).toThrow(/certificate/i);

    // Strictly "1", "0", or unset: reject "true" / "TRUE" / "maybe".
    for (const invalid of ['true', 'TRUE', 'false', 'maybe']) {
      expect(() =>
        resolveDogfoodOtaConfig({
          variant: 'production',
          projectRoot: MOBILE_ROOT,
          env: { OUTPOST_MOBILE_DOGFOOD_OTA: invalid },
        }),
      ).toThrow(/OUTPOST_MOBILE_DOGFOOD_OTA/);
    }

    // Dogfood OTA builds require a full 40-char hex commit SHA.
    expect(() =>
      resolveNativeBuildProvenance({
        variant: 'production',
        dogfoodOtaEnabled: true,
        env: {},
      }),
    ).toThrow(/40-character/);

    expect(() =>
      resolveNativeBuildProvenance({
        variant: 'production',
        dogfoodOtaEnabled: true,
        env: { OUTPOST_MOBILE_GIT_SHA: '1234567' },
      }),
    ).toThrow(/40-character/);

    expect(() =>
      resolveNativeBuildProvenance({
        variant: 'production',
        dogfoodOtaEnabled: false,
        env: { OUTPOST_MOBILE_GIT_SHA: 'not-a-sha!' },
      }),
    ).toThrow(/OUTPOST_MOBILE_GIT_SHA/);

    expect(() =>
      resolveNativeBuildProvenance({
        variant: 'production',
        dogfoodOtaEnabled: true,
        env: {
          OUTPOST_MOBILE_GIT_SHA: FULL_TEST_GIT_SHA,
          OUTPOST_MOBILE_BUILD_CHANNEL: 'release',
        },
      }),
    ).toThrow(/OUTPOST_MOBILE_BUILD_CHANNEL/);

    expect(() =>
      resolveNativeBuildProvenance({
        variant: 'production',
        dogfoodOtaEnabled: false,
        env: { OUTPOST_MOBILE_BUILD_CHANNEL: 'dogfood' },
      }),
    ).toThrow(/OUTPOST_MOBILE_BUILD_CHANNEL/);
  });

  it('cleans stale native git SHA metadata on iOS and Android when nativeGitSha is null', () => {
    const cleanedPlist = applyIosBuildProvenanceInfoPlist(
      {
        [IOS_NATIVE_GIT_SHA_PLIST_KEY]: FULL_TEST_GIT_SHA,
        [IOS_BUILD_CHANNEL_PLIST_KEY]: 'dogfood',
      },
      { nativeGitSha: null, buildChannel: 'release' },
    );
    expect(cleanedPlist[IOS_BUILD_CHANNEL_PLIST_KEY]).toBe('release');
    expect(cleanedPlist[IOS_NATIVE_GIT_SHA_PLIST_KEY]).toBeUndefined();

    const withShaManifest = applyAndroidBuildProvenanceManifest(createEmptyAndroidManifest(), {
      nativeGitSha: FULL_TEST_GIT_SHA,
      buildChannel: 'dogfood',
    });
    expect(findAndroidMetaData(withShaManifest, ANDROID_NATIVE_GIT_SHA_META_KEY)).toBe(
      `@string/${ANDROID_NATIVE_GIT_SHA_STRING_NAME}`,
    );
    const cleanedManifest = applyAndroidBuildProvenanceManifest(withShaManifest, {
      nativeGitSha: null,
      buildChannel: 'release',
    });
    expect(findAndroidMetaData(cleanedManifest, ANDROID_NATIVE_GIT_SHA_META_KEY)).toBeUndefined();
    expect(findAndroidMetaData(cleanedManifest, ANDROID_BUILD_CHANNEL_META_KEY)).toBe(
      `@string/${ANDROID_BUILD_CHANNEL_STRING_NAME}`,
    );

    const withShaStrings = applyAndroidBuildProvenanceStrings(createEmptyStringsXml(), {
      nativeGitSha: FULL_TEST_GIT_SHA,
      buildChannel: 'dogfood',
    });
    expect(findAndroidString(withShaStrings, ANDROID_NATIVE_GIT_SHA_STRING_NAME)).toBe(
      FULL_TEST_GIT_SHA,
    );
    const cleanedStrings = applyAndroidBuildProvenanceStrings(withShaStrings, {
      nativeGitSha: null,
      buildChannel: 'release',
    });
    expect(findAndroidString(cleanedStrings, ANDROID_NATIVE_GIT_SHA_STRING_NAME)).toBeUndefined();
    expect(findAndroidString(cleanedStrings, ANDROID_BUILD_CHANNEL_STRING_NAME)).toBe('release');
  });
});
