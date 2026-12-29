/** @jest-environment node */
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  convertCertificatePEMToCertificate,
  convertCertificateToCertificatePEM,
  convertKeyPairToPEM,
  generateKeyPair,
  generateSelfSignedCodeSigningCertificate,
  signBufferRSASHA256AndVerify,
  validateSelfSignedCertificate,
} from '@expo/code-signing-certificates';

import {
  DEFAULT_KEY_ID,
  SIGNATURE_ALGORITHM,
  buildProtocolV1Manifest,
  buildSignedOtaBundle,
  computeAssetDigests,
  deriveDeterministicUpdateId,
  formatExpoSignatureHeader,
  inferAssetContentType,
  isValidRfc3339Timestamp,
  parseExpoSignatureHeader,
  signManifestBytes,
  verifyManifestSignature,
} from './ota-signer.mjs';

const SCRIPT_PATH = path.resolve(__dirname, 'ota-signer.mjs');
const TEST_GIT_SHA = '0123456789abcdef0123456789abcdef01234567';
const TEST_UPDATE_ID = '11111111-1111-4111-8111-000000000001';
const TEST_CREATED_AT = '2026-03-01T12:00:00.000Z';

function createSdk58TestKeyAndCert() {
  const keyPair = generateKeyPair();
  const cert = generateSelfSignedCodeSigningCertificate({
    keyPair,
    validityNotBefore: new Date(Date.now() - 60_000),
    validityNotAfter: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
    commonName: 'Outpost OTA Signer Unit Test',
  });
  validateSelfSignedCertificate(cert, keyPair);
  const { privateKeyPEM, publicKeyPEM } = convertKeyPairToPEM(keyPair);
  const certificatePEM = convertCertificateToCertificatePEM(cert);
  return { keyPair, cert, privateKeyPEM, publicKeyPEM, certificatePEM };
}

function createExportFixture(rootDir: string, platform: 'ios' | 'android' = 'ios') {
  const bundleRel = `_expo/static/js/${platform}/entry-abcdef123456.hbc`;
  const bundleBytes = Buffer.from(
    `/* ${platform} hermes bundle payload */\nconsole.log("hello");\n`,
  );

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  const pngMd5 = crypto.createHash('md5').update(pngBytes).digest('hex');
  const pngRel = `assets/${pngMd5}`;

  const domJsBytes = Buffer.from('export const editor = () => "ready";\n');
  const domJsMd5 = crypto.createHash('md5').update(domJsBytes).digest('hex');
  const domJsRel = `www.bundle/${domJsMd5}.js`;

  const domHtmlBytes = Buffer.from(`<!doctype html><script src="./${domJsMd5}.js"></script>`);
  const domHtmlMd5 = crypto.createHash('md5').update(domHtmlBytes).digest('hex');
  const domHtmlRel = `www.bundle/${domHtmlMd5}.html`;

  for (const [rel, data] of [
    [bundleRel, bundleBytes],
    [pngRel, pngBytes],
    [domJsRel, domJsBytes],
    [domHtmlRel, domHtmlBytes],
  ] as const) {
    const abs = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data);
  }

  const metadata = {
    version: 0,
    bundler: 'metro',
    fileMetadata: {
      [platform]: {
        bundle: bundleRel,
        assets: [
          { path: pngRel, ext: 'png' },
          { path: domJsRel, ext: 'js' },
          { path: domHtmlRel, ext: 'html' },
          // Duplicate entry in metadata.json should be deduplicated cleanly.
          { path: pngRel, ext: 'png' },
        ],
      },
    },
  };
  fs.writeFileSync(path.join(rootDir, 'metadata.json'), JSON.stringify(metadata, null, 2));

  return {
    bundleBytes,
    pngBytes,
    pngMd5,
    domJsBytes,
    domJsMd5,
    domHtmlBytes,
    domHtmlMd5,
  };
}

describe('mobile/scripts/ota-signer.mjs', () => {
  it('uses Node built-ins only with zero mobile/node_modules imports', () => {
    const source = fs.readFileSync(SCRIPT_PATH, 'utf8');
    const staticFromImports = [
      ...source.matchAll(/^\s*(?:import|export)\s+[\s\S]*?\sfrom\s+['"]([^'"]+)['"]/gm),
    ].map((m) => m[1] ?? '');
    const bareSideEffectImports = [...source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)].map(
      (m) => m[1] ?? '',
    );
    const dynamicImportCalls = [...source.matchAll(/\bimport\s*\(([^)]*)\)/g)];
    expect(staticFromImports.length).toBeGreaterThan(0);
    for (const specifier of [...staticFromImports, ...bareSideEffectImports]) {
      expect(specifier).toMatch(/^node:/);
    }
    for (const call of dynamicImportCalls) {
      const literalMatch = /^\s*['"]([^'"]+)['"]\s*$/.exec(call[1] ?? '');
      expect(literalMatch).not.toBeNull();
      expect(literalMatch?.[1]).toMatch(/^node:/);
    }
    expect(source).not.toMatch(/\brequire\s*\(/);
  });

  it('builds a spec-compliant Expo Updates Protocol v1 manifest from expo export output including DOM assets', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-ota-signer-'));
    try {
      const fx = createExportFixture(tmpDir, 'ios');
      const result = buildProtocolV1Manifest({
        exportDir: tmpDir,
        platform: 'ios',
        runtimeVersion: 'fp-ios-abcdef123456',
        baseUrl: 'https://updates.outpost.tumbleweedlabs.com/',
        gitSha: TEST_GIT_SHA,
        publishSequence: 7,
        updateId: TEST_UPDATE_ID,
        createdAt: TEST_CREATED_AT,
        expoClient: {
          name: 'Outpost',
          slug: 'outpost',
          version: '0.1.0',
          extra: {
            outpostIdentity: { variant: 'production' },
            outpostBuild: { channel: 'dogfood', dogfoodOtaEnabled: true },
          },
        },
      });

      expect(result.manifest.id).toBe(TEST_UPDATE_ID);
      expect(result.manifest.createdAt).toBe(TEST_CREATED_AT);
      expect(result.manifest.runtimeVersion).toBe('fp-ios-abcdef123456');
      expect(result.manifest.metadata).toEqual({});
      expect(result.manifest.extra.expoClient.name).toBe('Outpost');
      expect(result.manifest.extra.expoClient.extra.outpostIdentity).toEqual({
        variant: 'production',
      });
      expect(result.manifest.extra.expoClient.extra.outpostBuild).toEqual({
        channel: 'dogfood',
        dogfoodOtaEnabled: true,
        gitSha: TEST_GIT_SHA,
        platform: 'ios',
        publishSequence: 7,
      });

      // Verify launchAsset digests & URL
      const expectedBundle = computeAssetDigests(fx.bundleBytes);
      expect(expectedBundle.base64UrlSha256).toHaveLength(43);
      expect(expectedBundle.base64UrlSha256).not.toContain('=');
      expect(result.manifest.launchAsset).toEqual({
        hash: expectedBundle.base64UrlSha256,
        key: expectedBundle.md5Hex,
        contentType: 'application/javascript',
        fileExtension: '.bundle',
        url: `https://updates.outpost.tumbleweedlabs.com/api/assets/${expectedBundle.sha256Hex}`,
      });

      // Verify deduplicated assets including Metro PNG + "use dom" JS & HTML
      expect(result.manifest.assets).toHaveLength(3);
      const pngAsset = result.manifest.assets.find((a) => a.fileExtension === '.png');
      const domJsAsset = result.manifest.assets.find((a) => a.fileExtension === '.js');
      const domHtmlAsset = result.manifest.assets.find((a) => a.fileExtension === '.html');
      expect(pngAsset).toBeDefined();
      expect(pngAsset?.key).toBe(fx.pngMd5);
      expect(pngAsset?.contentType).toBe('image/png');
      expect(domJsAsset?.key).toBe(fx.domJsMd5);
      expect(domJsAsset?.contentType).toBe('application/javascript');
      expect(domHtmlAsset?.key).toBe(fx.domHtmlMd5);
      expect(domHtmlAsset?.contentType).toBe('text/html');

      // Every asset key must be safe (no path separators) for Expo's .expo-internal storage
      for (const a of [result.manifest.launchAsset, ...result.manifest.assets]) {
        expect(a.key).not.toMatch(/[/\\]/);
        expect(a.fileExtension).toMatch(/^\.[A-Za-z0-9]+$/);
      }

      // Unique upload map holds launchAsset + 3 unique assets
      expect(result.assetsBySha256.size).toBe(4);
      expect(Buffer.isBuffer(result.manifestBytes)).toBe(true);
      expect(JSON.parse(result.manifestBytes.toString('utf8'))).toEqual(result.manifest);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('produces signatures byte-for-byte identical to real Expo SDK 58 @expo/code-signing-certificates', () => {
    const { keyPair, cert, privateKeyPEM, certificatePEM } = createSdk58TestKeyAndCert();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-ota-sdk58-'));
    try {
      createExportFixture(tmpDir, 'android');
      const signed = buildSignedOtaBundle({
        exportDir: tmpDir,
        platform: 'android',
        runtimeVersion: 'fp-android-999999',
        baseUrl: 'https://updates.outpost.tumbleweedlabs.com',
        gitSha: TEST_GIT_SHA,
        publishSequence: 42,
        updateId: TEST_UPDATE_ID,
        createdAt: TEST_CREATED_AT,
        privateKeyPem: privateKeyPEM,
        certificatePem: certificatePEM,
      });

      // Independent SDK 58 signing using @expo/code-signing-certificates (node-forge)
      const sdk58Base64Sig = signBufferRSASHA256AndVerify(
        keyPair.privateKey,
        cert,
        signed.manifestBytes,
      );

      expect(signed.signatureBase64).toBe(sdk58Base64Sig);
      expect(signed.signatureHeader).toBe(
        `sig="${sdk58Base64Sig}", keyid="${DEFAULT_KEY_ID}", alg="${SIGNATURE_ALGORITHM}"`,
      );
      expect(signed.publishMetadata).toEqual({
        platform: 'android',
        runtimeVersion: 'fp-android-999999',
        updateId: TEST_UPDATE_ID,
        gitSha: TEST_GIT_SHA,
        publishSequence: 42,
        signature: signed.signatureHeader,
      });

      // Verify offline verifier accepts exact bytes and rejects tampered bytes
      expect(
        verifyManifestSignature({
          manifestBytes: signed.manifestBytes,
          signatureHeader: signed.signatureHeader,
          certificatePem: certificatePEM,
        }).valid,
      ).toBe(true);

      const tampered = Buffer.from(signed.manifestBytes);
      tampered[tampered.length - 1] = tampered[tampered.length - 1] === 0x7d ? 0x20 : 0x7d;
      expect(
        verifyManifestSignature({
          manifestBytes: tampered,
          signatureHeader: signed.signatureHeader,
          certificatePem: certificatePEM,
        }).valid,
      ).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces strict SFV string syntax, HTTPS defaults, path-traversal guards, and RSA key checks', () => {
    // Valid SFV round-trip
    const sampleSig = Buffer.from('test-signature-bytes').toString('base64');
    const header = formatExpoSignatureHeader({ signatureBase64: sampleSig });
    expect(header).toBe(`sig="${sampleSig}", keyid="main", alg="rsa-v1_5-sha256"`);
    expect(parseExpoSignatureHeader(header).signatureBase64).toBe(sampleSig);

    // Rejects SFV Byte Sequences (:base64:), unknown keys, duplicate keys, missing sig, bad base64
    for (const bad of [
      `sig=:${sampleSig}:, keyid="main", alg="rsa-v1_5-sha256"`,
      `keyid="main", alg="rsa-v1_5-sha256"`,
      `sig="${sampleSig}", keyid="main", alg="rsa-v1_5-sha256", extra="1"`,
      `sig="${sampleSig}", sig="${sampleSig}", keyid="main", alg="rsa-v1_5-sha256"`,
      `sig="not!valid!base64", keyid="main", alg="rsa-v1_5-sha256"`,
      `sig, keyid="main", alg="rsa-v1_5-sha256"`,
    ]) {
      expect(() => parseExpoSignatureHeader(bad)).toThrow();
    }

    // Rejects <2048-bit RSA keys
    const weakKey = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
    const weakPem = weakKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(() =>
      signManifestBytes({
        manifestBytes: Buffer.from('{}'),
        privateKeyPem: weakPem,
      }),
    ).toThrow(/2048/);

    // Rejects insecure http:// baseUrl by default, allows only when allowInsecureHttp: true
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-ota-validate-'));
    try {
      createExportFixture(tmpDir, 'ios');
      expect(() =>
        buildProtocolV1Manifest({
          exportDir: tmpDir,
          platform: 'ios',
          runtimeVersion: 'fp-1',
          baseUrl: 'http://127.0.0.1:8080',
          gitSha: TEST_GIT_SHA,
          publishSequence: 1,
        }),
      ).toThrow(/https/i);

      const allowed = buildProtocolV1Manifest({
        exportDir: tmpDir,
        platform: 'ios',
        runtimeVersion: 'fp-1',
        baseUrl: 'http://127.0.0.1:8080',
        gitSha: TEST_GIT_SHA,
        publishSequence: 1,
        allowInsecureHttp: true,
      });
      expect(allowed.manifest.launchAsset.url).toMatch(
        /^http:\/\/127\.0\.0\.1:8080\/api\/assets\/[0-9a-f]{64}$/,
      );

      // Rejects path traversal inside metadata.json
      const badMetaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-ota-traversal-'));
      try {
        fs.writeFileSync(
          path.join(badMetaDir, 'metadata.json'),
          JSON.stringify({
            version: 0,
            bundler: 'metro',
            fileMetadata: {
              ios: {
                bundle: '../outside.js',
                assets: [],
              },
            },
          }),
        );
        expect(() =>
          buildProtocolV1Manifest({
            exportDir: badMetaDir,
            platform: 'ios',
            runtimeVersion: 'fp-1',
            baseUrl: 'https://updates.outpost.tumbleweedlabs.com',
            gitSha: TEST_GIT_SHA,
            publishSequence: 1,
          }),
        ).toThrow(/escape|traversal|outside/i);
      } finally {
        fs.rmSync(badMetaDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    expect(inferAssetContentType('png')).toBe('image/png');
    expect(inferAssetContentType('.ttf')).toBe('font/ttf');
    expect(inferAssetContentType('unknown-ext')).toBe('application/octet-stream');
  });

  it('validates strict RFC 3339 timestamps, safe asset extensions, deterministic update IDs, and certificate validity/key usage', () => {
    // Strict RFC 3339 validation
    expect(isValidRfc3339Timestamp('2026-03-01T12:00:00Z')).toBe(true);
    expect(isValidRfc3339Timestamp('2026-03-01T12:00:00.123456789Z')).toBe(true);
    expect(isValidRfc3339Timestamp('2026-03-01T12:00:00-08:00')).toBe(true);
    for (const badTs of [
      '2026-03-01',
      '2026-03-01 12:00:00Z',
      '2026-03-01T12:00:00',
      '2026-02-31T12:00:00Z',
      '2026-03-01t12:00:00z',
      'not-a-timestamp',
    ]) {
      expect(isValidRfc3339Timestamp(badTs)).toBe(false);
    }

    // Deterministic UUIDv5-style derivation is stable for identical inputs and varies on any tuple field
    const id1 = deriveDeterministicUpdateId({
      platform: 'ios',
      runtimeVersion: 'fp-ios-v1',
      gitSha: TEST_GIT_SHA,
      publishSequence: 5,
    });
    const id2 = deriveDeterministicUpdateId({
      platform: 'ios',
      runtimeVersion: 'fp-ios-v1',
      gitSha: TEST_GIT_SHA,
      publishSequence: 5,
    });
    const idOtherSeq = deriveDeterministicUpdateId({
      platform: 'ios',
      runtimeVersion: 'fp-ios-v1',
      gitSha: TEST_GIT_SHA,
      publishSequence: 6,
    });
    const idOtherPlat = deriveDeterministicUpdateId({
      platform: 'android',
      runtimeVersion: 'fp-ios-v1',
      gitSha: TEST_GIT_SHA,
      publishSequence: 5,
    });
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(id1).not.toBe(idOtherSeq);
    expect(id1).not.toBe(idOtherPlat);

    const cliId = execFileSync(
      process.execPath,
      [
        SCRIPT_PATH,
        'derive-update-id',
        '--platform',
        'ios',
        '--runtime-version',
        'fp-ios-v1',
        '--git-sha',
        TEST_GIT_SHA,
        '--publish-sequence',
        '5',
      ],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', NODE_PATH: '' } },
    ).trim();
    expect(cliId).toBe(id1);

    // Rejects non-RFC3339 createdAt and unsafe fileExtension in export metadata
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-ota-strict-'));
    try {
      createExportFixture(tmpDir, 'ios');
      expect(() =>
        buildProtocolV1Manifest({
          exportDir: tmpDir,
          platform: 'ios',
          runtimeVersion: 'fp-ios-v1',
          baseUrl: 'https://updates.outpost.tumbleweedlabs.com',
          gitSha: TEST_GIT_SHA,
          publishSequence: 1,
          createdAt: '2026-03-01',
        }),
      ).toThrow(/RFC 3339/i);

      // Default updateId uses deriveDeterministicUpdateId
      const defaultBuilt = buildProtocolV1Manifest({
        exportDir: tmpDir,
        platform: 'ios',
        runtimeVersion: 'fp-ios-v1',
        baseUrl: 'https://updates.outpost.tumbleweedlabs.com',
        gitSha: TEST_GIT_SHA,
        publishSequence: 5,
        createdAt: TEST_CREATED_AT,
      });
      expect(defaultBuilt.manifest.id).toBe(id1);

      // Unsafe asset fileExtension rejected
      const badExtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-ota-badext-'));
      try {
        createExportFixture(badExtDir, 'ios');
        const metaPath = path.join(badExtDir, 'metadata.json');
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
          fileMetadata: { ios: { assets: { path: string; ext: string }[] } };
        };
        meta.fileMetadata.ios.assets[0] = {
          path: meta.fileMetadata.ios.assets[0]?.path ?? '',
          ext: 'png?foo=bar',
        };
        fs.writeFileSync(metaPath, JSON.stringify(meta));
        expect(() =>
          buildProtocolV1Manifest({
            exportDir: badExtDir,
            platform: 'ios',
            runtimeVersion: 'fp-ios-v1',
            baseUrl: 'https://updates.outpost.tumbleweedlabs.com',
            gitSha: TEST_GIT_SHA,
            publishSequence: 1,
          }),
        ).toThrow(/Invalid asset file extension/i);
      } finally {
        fs.rmSync(badExtDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Certificate validity date checks (not-yet-valid and expired) via injectable nowMs
    const { privateKeyPEM, certificatePEM } = createSdk58TestKeyAndCert();
    const manifestBytes = Buffer.from('{"test":true}', 'utf8');
    const signed = signManifestBytes({ manifestBytes, privateKeyPem: privateKeyPEM });
    const cert = new crypto.X509Certificate(certificatePEM);
    const validFromMs = Date.parse(cert.validFrom);
    const validToMs = Date.parse(cert.validTo);

    expect(() =>
      verifyManifestSignature({
        manifestBytes,
        signatureHeader: signed.signatureHeader,
        certificatePem: certificatePEM,
        nowMs: validFromMs - 60_000,
      }),
    ).toThrow(/not valid until/i);

    expect(() =>
      verifyManifestSignature({
        manifestBytes,
        signatureHeader: signed.signatureHeader,
        certificatePem: certificatePEM,
        nowMs: validToMs + 60_000,
      }),
    ).toThrow(/expired/i);

    // Certificate missing digitalSignature key usage is rejected
    const noKuDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-ota-noku-'));
    try {
      const noKuKey = path.join(noKuDir, 'key.pem');
      const noKuCert = path.join(noKuDir, 'cert.pem');
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          noKuKey,
          '-out',
          noKuCert,
          '-days',
          '365',
          '-subj',
          '/CN=NoKeyUsageTest',
          '-addext',
          'basicConstraints=critical,CA:FALSE',
          '-addext',
          'keyUsage=critical,keyEncipherment',
          '-addext',
          'extendedKeyUsage=critical,codeSigning',
        ],
        { stdio: 'pipe' },
      );
      const noKuKeyPem = fs.readFileSync(noKuKey, 'utf8');
      const noKuCertPem = fs.readFileSync(noKuCert, 'utf8');
      const noKuSig = signManifestBytes({ manifestBytes, privateKeyPem: noKuKeyPem });
      expect(() =>
        verifyManifestSignature({
          manifestBytes,
          signatureHeader: noKuSig.signatureHeader,
          certificatePem: noKuCertPem,
        }),
      ).toThrow(/digitalSignature/i);
    } finally {
      fs.rmSync(noKuDir, { recursive: true, force: true });
    }
  });

  it('supports CLI offline signing without mobile/node_modules', () => {
    const { privateKeyPEM, certificatePEM } = createSdk58TestKeyAndCert();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-ota-cli-'));
    try {
      const exportDir = path.join(tmpDir, 'dist');
      const outDir = path.join(tmpDir, 'signed');
      fs.mkdirSync(exportDir, { recursive: true });
      createExportFixture(exportDir, 'ios');

      const keyFile = path.join(tmpDir, 'private.pem');
      const certFile = path.join(tmpDir, 'cert.pem');
      fs.writeFileSync(keyFile, privateKeyPEM);
      fs.writeFileSync(certFile, certificatePEM);

      const stdout = execFileSync(
        process.execPath,
        [
          SCRIPT_PATH,
          'sign',
          '--export-dir',
          exportDir,
          '--platform',
          'ios',
          '--runtime-version',
          'fp-cli-test',
          '--base-url',
          'https://updates.outpost.tumbleweedlabs.com',
          '--git-sha',
          TEST_GIT_SHA,
          '--publish-sequence',
          '3',
          '--update-id',
          TEST_UPDATE_ID,
          '--created-at',
          TEST_CREATED_AT,
          '--private-key-file',
          keyFile,
          '--certificate-file',
          certFile,
          '--output-dir',
          outDir,
        ],
        {
          encoding: 'utf8',
          env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', NODE_PATH: '' },
        },
      );

      const parsed = JSON.parse(stdout);
      expect(parsed.publishMetadata.updateId).toBe(TEST_UPDATE_ID);
      expect(parsed.publishMetadata.publishSequence).toBe(3);
      expect(parsed.assetCount).toBe(4);

      const manifestBytes = fs.readFileSync(path.join(outDir, 'manifest.json'));
      const sigHeader = fs.readFileSync(path.join(outDir, 'signature.txt'), 'utf8').trim();
      expect(
        verifyManifestSignature({
          manifestBytes,
          signatureHeader: sigHeader,
          certificatePem: certificatePEM,
        }).valid,
      ).toBe(true);

      // Verify committed test cert fixture parses via @expo/code-signing-certificates too
      const testCertPem = fs.readFileSync(
        path.resolve(__dirname, '../certs/test-certificate.pem'),
        'utf8',
      );
      expect(() => convertCertificatePEMToCertificate(testCertPem)).not.toThrow();

      const badCli = spawnSync(process.execPath, [SCRIPT_PATH, 'unknown-cmd'], {
        encoding: 'utf8',
      });
      expect(badCli.status).toBe(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('independently verifies the committed Expo SDK 58 golden fixture with @expo/code-signing-certificates and ota-signer', () => {
    const goldenPath = path.resolve(
      __dirname,
      '../../internal/updates/testdata/expo_sdk58_golden.json',
    );
    const golden = JSON.parse(fs.readFileSync(goldenPath, 'utf8')) as {
      certificatePem: string;
      keyId: string;
      alg: string;
      manifestJson: string;
      signatureBase64: string;
      expoSignatureHeader: string;
      malformedSfvSignatures: string[];
    };

    // 1. Parse and verify with real Expo SDK 58 @expo/code-signing-certificates (node-forge)
    const forgeCert = convertCertificatePEMToCertificate(golden.certificatePem);
    const digest = crypto
      .createHash('sha256')
      .update(Buffer.from(golden.manifestJson, 'utf8'))
      .digest();
    const rawSig = Buffer.from(golden.signatureBase64, 'base64');
    const forgeValid = (
      forgeCert.publicKey as unknown as { verify: (md: string, sig: string) => boolean }
    ).verify(digest.toString('binary'), rawSig.toString('binary'));
    expect(forgeValid).toBe(true);

    // 2. Verify with our Node built-in ota-signer verifier
    const verified = verifyManifestSignature({
      manifestBytes: Buffer.from(golden.manifestJson, 'utf8'),
      signatureHeader: golden.expoSignatureHeader,
      certificatePem: golden.certificatePem,
      expectedKeyId: golden.keyId,
      nowMs: Date.parse('2026-06-01T00:00:00Z'),
    });
    expect(verified).toEqual({
      valid: true,
      keyId: golden.keyId,
      alg: golden.alg,
      signatureBase64: golden.signatureBase64,
    });

    // 3. Rejects tampered manifest bytes and malformed SFV byte sequences (:base64:)
    const tampered = Buffer.from(golden.manifestJson, 'utf8');
    tampered[0] = 0x20;
    expect(
      verifyManifestSignature({
        manifestBytes: tampered,
        signatureHeader: golden.expoSignatureHeader,
        certificatePem: golden.certificatePem,
        expectedKeyId: golden.keyId,
        nowMs: Date.parse('2026-06-01T00:00:00Z'),
      }).valid,
    ).toBe(false);

    const byteSeqSfv = golden.malformedSfvSignatures[0];
    expect(byteSeqSfv).toContain('sig=:');
    expect(() => parseExpoSignatureHeader(byteSeqSfv ?? '')).toThrow(
      /quoted string|byte sequences/i,
    );
  });
});
