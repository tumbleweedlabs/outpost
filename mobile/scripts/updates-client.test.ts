/** @jest-environment node */
import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  convertCertificateToCertificatePEM,
  convertKeyPairToPEM,
  generateKeyPair,
  generateSelfSignedCodeSigningCertificate,
} from '@expo/code-signing-certificates';

import { buildSignedOtaBundle } from './ota-signer.mjs';
import {
  RETRYABLE_HTTP_STATUSES,
  UpdatesClientError,
  buildPublishMultipartPayload,
  getDeliveryState,
  getDeliveryStates,
  getFingerprint,
  getFingerprints,
  publishExportedUpdate,
  publishUpdate,
  putDeliveryState,
  putFingerprint,
} from './updates-client.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = path.resolve(__dirname, 'updates-client.mjs');
const TEST_GIT_SHA = '0123456789abcdef0123456789abcdef01234567';
const TEST_UPDATE_ID = '22222222-2222-4222-8222-000000000002';
const TEST_CREATED_AT = '2026-03-01T12:00:00.000Z';

function createExportFixture(rootDir: string) {
  const bundleRel = '_expo/static/js/ios/entry-1234.hbc';
  const bundleBytes = Buffer.from('console.log("updates-client-test");');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
  const pngMd5 = crypto.createHash('md5').update(pngBytes).digest('hex');
  const pngRel = `assets/${pngMd5}`;

  for (const [rel, data] of [
    [bundleRel, bundleBytes],
    [pngRel, pngBytes],
  ] as const) {
    const abs = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data);
  }
  fs.writeFileSync(
    path.join(rootDir, 'metadata.json'),
    JSON.stringify({
      version: 0,
      bundler: 'metro',
      fileMetadata: {
        ios: {
          bundle: bundleRel,
          assets: [{ path: pngRel, ext: 'png' }],
        },
      },
    }),
  );
}

function createSigningMaterials() {
  const keyPair = generateKeyPair();
  const cert = generateSelfSignedCodeSigningCertificate({
    keyPair,
    validityNotBefore: new Date(Date.now() - 60_000),
    validityNotAfter: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
    commonName: 'Outpost Client Test',
  });
  return {
    privateKeyPem: convertKeyPairToPEM(keyPair).privateKeyPEM,
    certificatePem: convertCertificateToCertificatePEM(cert),
  };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('mobile/scripts/updates-client.mjs', () => {
  it('uses Node built-ins and ./ota-signer.mjs only with zero mobile/node_modules imports', () => {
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
      expect(specifier).toMatch(/^(node:|\.\/ota-signer\.mjs$)/);
    }
    for (const call of dynamicImportCalls) {
      const literalMatch = /^\s*['"]([^'"]+)['"]\s*$/.exec(call[1] ?? '');
      expect(literalMatch).not.toBeNull();
      expect(literalMatch?.[1]).toMatch(/^(node:|\.\/ota-signer\.mjs$)/);
    }
    expect(source).not.toMatch(/\brequire\s*\(/);
  });

  it('builds exact multipart/form-data payload and retries POST /api/publish with identical Idempotency-Key', async () => {
    expect(RETRYABLE_HTTP_STATUSES).toEqual([408, 429, 500, 502, 503, 504]);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-client-pub-'));
    try {
      createExportFixture(tmpDir);
      const { privateKeyPem, certificatePem } = createSigningMaterials();
      const signed = buildSignedOtaBundle({
        exportDir: tmpDir,
        platform: 'ios',
        runtimeVersion: 'fp-ios-1',
        baseUrl: 'https://updates.outpost.tumbleweedlabs.com',
        gitSha: TEST_GIT_SHA,
        publishSequence: 5,
        updateId: TEST_UPDATE_ID,
        createdAt: TEST_CREATED_AT,
        privateKeyPem,
        certificatePem,
      });

      const multipart = buildPublishMultipartPayload({
        metadata: signed.publishMetadata,
        manifestBytes: signed.manifestBytes,
        assets: signed.assetsBySha256,
      });
      expect(multipart.contentType).toBe(`multipart/form-data; boundary=${multipart.boundary}`);
      const payloadText = multipart.body.toString('utf8');
      expect(payloadText).toContain('Content-Disposition: form-data; name="metadata"');
      expect(payloadText).toContain('Content-Disposition: form-data; name="manifest"');
      expect(payloadText).toContain(`expo-signature: ${signed.signatureHeader}`);
      for (const sha of signed.assetsBySha256.keys()) {
        expect(payloadText).toContain(`Content-Disposition: form-data; name="asset:${sha}"`);
      }

      const seenIdempotencyKeys: string[] = [];
      const seenAuthHeaders: string[] = [];
      const sleepDelays: number[] = [];
      let attempt = 0;

      const fetchImpl: typeof fetch = async (input, init) => {
        attempt += 1;
        expect(String(input)).toBe('https://updates.outpost.tumbleweedlabs.com/api/publish');
        expect(init?.method).toBe('POST');
        expect(init?.redirect).toBe('error');
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(headers.get('authorization') ?? '');
        seenIdempotencyKeys.push(headers.get('idempotency-key') ?? '');

        if (attempt === 1) {
          throw new Error('simulated ECONNRESET');
        }
        if (attempt === 2) {
          return jsonResponse(
            503,
            { error: 'unavailable', message: 'try again' },
            { 'retry-after': '0' },
          );
        }
        return jsonResponse(200, {
          status: 'published',
          platform: 'ios',
          runtimeVersion: 'fp-ios-1',
          updateId: TEST_UPDATE_ID,
          gitSha: TEST_GIT_SHA,
          publishSequence: 5,
          deduplicated: false,
        });
      };

      const res = await publishUpdate({
        baseUrl: 'https://updates.outpost.tumbleweedlabs.com',
        token: 'secret-token',
        signedBundle: signed,
        idempotencyKey: 'pub-ios-seq-5',
        fetchImpl,
        sleep: async (ms) => {
          sleepDelays.push(ms);
        },
        warn: () => {},
      });

      expect(attempt).toBe(3);
      expect(seenAuthHeaders).toEqual([
        'Bearer secret-token',
        'Bearer secret-token',
        'Bearer secret-token',
      ]);
      expect(seenIdempotencyKeys).toEqual(['pub-ios-seq-5', 'pub-ios-seq-5', 'pub-ios-seq-5']);
      expect(sleepDelays).toHaveLength(2);
      expect(res.status).toBe('published');
      expect(res.updateId).toBe(TEST_UPDATE_ID);

      // Non-retryable 409 stale_sequence fails immediately without retrying
      let conflictAttempts = 0;
      await expect(
        publishUpdate({
          baseUrl: 'https://updates.outpost.tumbleweedlabs.com',
          token: 'secret-token',
          signedBundle: signed,
          fetchImpl: async () => {
            conflictAttempts += 1;
            return jsonResponse(409, { error: 'stale_sequence', message: 'got 5, current 6' });
          },
          sleep: async () => {},
          warn: () => {},
        }),
      ).rejects.toMatchObject({
        name: 'UpdatesClientError',
        status: 409,
        errorCode: 'stale_sequence',
      });
      expect(conflictAttempts).toBe(1);

      // Non-retryable 503 certificate_invalid fails immediately without retrying
      let certInvalidAttempts = 0;
      await expect(
        publishUpdate({
          baseUrl: 'https://updates.outpost.tumbleweedlabs.com',
          token: 'secret-token',
          signedBundle: signed,
          fetchImpl: async () => {
            certInvalidAttempts += 1;
            return jsonResponse(503, { error: 'certificate_invalid', message: 'cert expired' });
          },
          sleep: async () => {},
          warn: () => {},
        }),
      ).rejects.toMatchObject({
        name: 'UpdatesClientError',
        status: 503,
        errorCode: 'certificate_invalid',
      });
      expect(certInvalidAttempts).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects non-not_found 404s, non-RFC3339 timestamps, and respects redirect/timeout/caller AbortSignal', async () => {
    const baseOpts = {
      baseUrl: 'https://updates.outpost.tumbleweedlabs.com',
      token: 'state-token',
      sleep: async () => {},
      warn: () => {},
    };

    // Proxy HTML 404 must throw rather than silently returning null
    await expect(
      getFingerprint({
        ...baseOpts,
        platform: 'ios',
        fetchImpl: async (_input, init) => {
          expect(init?.redirect).toBe('error');
          expect(init?.signal).toBeInstanceOf(AbortSignal);
          return new Response('<html>404 Not Found</html>', {
            status: 404,
            headers: { 'content-type': 'text/html' },
          });
        },
      }),
    ).rejects.toMatchObject({
      name: 'UpdatesClientError',
      status: 404,
    });

    // Plain-text 404 and JSON 404 with different error code must also throw on getDeliveryState
    await expect(
      getDeliveryState({
        ...baseOpts,
        platform: 'android',
        fetchImpl: async () =>
          new Response('404 page not found', {
            status: 404,
            headers: { 'content-type': 'text/plain' },
          }),
      }),
    ).rejects.toMatchObject({
      name: 'UpdatesClientError',
      status: 404,
    });

    await expect(
      getFingerprint({
        ...baseOpts,
        platform: 'ios',
        fetchImpl: async () => jsonResponse(404, { error: 'route_missing', message: 'proxy 404' }),
      }),
    ).rejects.toMatchObject({
      name: 'UpdatesClientError',
      status: 404,
      errorCode: 'route_missing',
    });

    // Strict RFC 3339 validation rejects date-only strings on uploadedAt and updatedAt
    await expect(
      putFingerprint({
        ...baseOpts,
        platform: 'ios',
        fingerprint: 'fp-ios-1',
        buildNumber: 40000002,
        nativeGitSha: TEST_GIT_SHA,
        uploadedAt: '2026-03-01',
        nativeSequence: 1,
        fetchImpl: async () => jsonResponse(200, {}),
      }),
    ).rejects.toThrow(/RFC 3339/i);

    await expect(
      putDeliveryState({
        ...baseOpts,
        platform: 'ios',
        lastDeliveredGitSha: TEST_GIT_SHA,
        lastDeliveredKind: 'ota',
        deliverySequence: 2,
        updatedAt: '2026-03-01',
        fetchImpl: async () => jsonResponse(200, {}),
      }),
    ).rejects.toThrow(/RFC 3339/i);

    // Caller-supplied AbortSignal aborts immediately without retrying
    const controller = new AbortController();
    controller.abort(new Error('caller cancelled'));
    let abortAttempts = 0;
    await expect(
      getFingerprints({
        ...baseOpts,
        timeoutMs: 5000,
        signal: controller.signal,
        fetchImpl: async (_input, init) => {
          abortAttempts += 1;
          expect(init?.redirect).toBe('error');
          expect(init?.signal?.aborted).toBe(true);
          throw init?.signal?.reason ?? new Error('aborted');
        },
      }),
    ).rejects.toThrow(/failed after 1 attempt/i);
    expect(abortAttempts).toBe(1);
  });

  it('supports fingerprints and delivery-state CRUD with exact wire fields, 404 null handling, and Idempotency-Key retries', async () => {
    const calls: { method: string; url: string; headers: Headers; body: string | null }[] = [];
    let putFpAttempt = 0;
    let putDsAttempt = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? init.body : null;
      calls.push({ method, url, headers, body });

      if (method === 'GET' && url.endsWith('/api/fingerprints')) {
        return jsonResponse(200, {
          ios: {
            platform: 'ios',
            fingerprint: 'fp-ios-1',
            buildNumber: 40000002,
            nativeGitSha: TEST_GIT_SHA,
            uploadedAt: '2026-03-01T10:00:00Z',
            nativeSequence: 1,
          },
        });
      }
      if (method === 'GET' && url.endsWith('/api/fingerprints/android')) {
        return jsonResponse(404, { error: 'not_found', message: 'fingerprint not found' });
      }
      if (method === 'PUT' && url.endsWith('/api/fingerprints/ios')) {
        putFpAttempt += 1;
        if (putFpAttempt === 1) {
          return jsonResponse(502, { error: 'bad_gateway', message: 'transient' });
        }
        return jsonResponse(200, {
          status: 'updated',
          platform: 'ios',
          fingerprint: 'fp-ios-2',
          buildNumber: 40000004,
          nativeGitSha: TEST_GIT_SHA,
          uploadedAt: '2026-03-01T11:00:00Z',
          nativeSequence: 2,
          deliveryState: {
            platform: 'ios',
            lastDeliveredGitSha: TEST_GIT_SHA,
            lastDeliveredKind: 'native',
            deliverySequence: 2,
            runtimeVersion: 'fp-ios-2',
            buildNumber: 40000004,
            updatedAt: '2026-03-01T11:00:00Z',
          },
          deduplicated: false,
        });
      }
      if (method === 'GET' && url.endsWith('/api/delivery-state')) {
        return jsonResponse(200, {});
      }
      if (method === 'GET' && url.endsWith('/api/delivery-state/ios')) {
        return jsonResponse(404, { error: 'not_found', message: 'delivery state not found' });
      }
      if (method === 'PUT' && url.endsWith('/api/delivery-state/ios')) {
        putDsAttempt += 1;
        if (putDsAttempt === 1) {
          return jsonResponse(
            429,
            { error: 'rate_limited', message: 'slow down' },
            { 'retry-after': '0' },
          );
        }
        return jsonResponse(200, {
          status: 'updated',
          platform: 'ios',
          lastDeliveredGitSha: TEST_GIT_SHA,
          lastDeliveredKind: 'ota',
          deliverySequence: 3,
          runtimeVersion: 'fp-ios-2',
          updateId: TEST_UPDATE_ID,
          updatedAt: '2026-03-01T12:00:00Z',
        });
      }

      return jsonResponse(500, { error: 'unexpected', message: `${method} ${url}` });
    };

    const baseOpts = {
      baseUrl: 'https://updates.outpost.tumbleweedlabs.com',
      token: 'state-token',
      fetchImpl,
      sleep: async () => {},
      warn: () => {},
    };

    const fps = await getFingerprints(baseOpts);
    expect(fps.ios?.fingerprint).toBe('fp-ios-1');
    expect(fps.ios?.nativeGitSha).toBe(TEST_GIT_SHA);
    expect(fps.ios?.nativeSequence).toBe(1);

    expect(await getFingerprint({ ...baseOpts, platform: 'android' })).toBeNull();

    const fpRes = await putFingerprint({
      ...baseOpts,
      platform: 'ios',
      fingerprint: 'fp-ios-2',
      buildNumber: 40000004,
      nativeGitSha: TEST_GIT_SHA,
      uploadedAt: '2026-03-01T11:00:00Z',
      nativeSequence: 2,
      idempotencyKey: 'fp-ios-seq-2',
    });
    expect(putFpAttempt).toBe(2);
    expect(fpRes.status).toBe('updated');
    expect(fpRes.nativeSequence).toBe(2);

    const fpCalls = calls.filter(
      (c) => c.method === 'PUT' && c.url.endsWith('/api/fingerprints/ios'),
    );
    expect(fpCalls).toHaveLength(2);
    expect(fpCalls[0]?.headers.get('idempotency-key')).toBe('fp-ios-seq-2');
    expect(fpCalls[1]?.headers.get('idempotency-key')).toBe('fp-ios-seq-2');
    expect(JSON.parse(fpCalls[0]?.body ?? '{}')).toEqual({
      fingerprint: 'fp-ios-2',
      buildNumber: 40000004,
      nativeGitSha: TEST_GIT_SHA,
      uploadedAt: '2026-03-01T11:00:00Z',
      nativeSequence: 2,
    });

    expect(await getDeliveryStates(baseOpts)).toEqual({});
    expect(await getDeliveryState({ ...baseOpts, platform: 'ios' })).toBeNull();

    const dsRes = await putDeliveryState({
      ...baseOpts,
      platform: 'ios',
      lastDeliveredGitSha: TEST_GIT_SHA,
      lastDeliveredKind: 'ota',
      deliverySequence: 3,
      runtimeVersion: 'fp-ios-2',
      updateId: TEST_UPDATE_ID,
      idempotencyKey: 'ds-ios-seq-3',
    });
    expect(putDsAttempt).toBe(2);
    expect(dsRes.deliverySequence).toBe(3);

    // Rejects http:// by default
    await expect(
      getFingerprints({
        baseUrl: 'http://127.0.0.1:9999',
        token: 'state-token',
        fetchImpl,
      }),
    ).rejects.toThrow(/https/i);
  });

  it('runs CLI subcommands end-to-end against a real local HTTP server without mobile/node_modules', async () => {
    const received: { method: string; url: string; auth: string; idemp: string; body: Buffer }[] =
      [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        received.push({
          method: req.method ?? '',
          url: req.url ?? '',
          auth: String(req.headers.authorization ?? ''),
          idemp: String(req.headers['idempotency-key'] ?? ''),
          body,
        });
        if (req.method === 'PUT' && req.url === '/api/fingerprints/ios') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'updated',
              platform: 'ios',
              fingerprint: 'fp-cli-1',
              buildNumber: 40000010,
              nativeGitSha: TEST_GIT_SHA,
              uploadedAt: '2026-03-01T12:00:00Z',
              nativeSequence: 1,
              deliveryState: {
                platform: 'ios',
                lastDeliveredGitSha: TEST_GIT_SHA,
                lastDeliveredKind: 'native',
                deliverySequence: 1,
                runtimeVersion: 'fp-cli-1',
                buildNumber: 40000010,
                updatedAt: '2026-03-01T12:00:00Z',
              },
            }),
          );
          return;
        }
        if (req.method === 'POST' && req.url === '/api/publish') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'published',
              platform: 'ios',
              runtimeVersion: 'fp-cli-1',
              updateId: TEST_UPDATE_ID,
              gitSha: TEST_GIT_SHA,
              publishSequence: 2,
              deduplicated: false,
            }),
          );
          return;
        }
        if (req.method === 'GET' && req.url === '/api/delivery-state') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({}));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found', message: 'missing' }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind local test server');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-client-cli-'));
    try {
      const exportDir = path.join(tmpDir, 'dist');
      fs.mkdirSync(exportDir, { recursive: true });
      createExportFixture(exportDir);
      const { privateKeyPem, certificatePem } = createSigningMaterials();
      const keyFile = path.join(tmpDir, 'priv.pem');
      const certFile = path.join(tmpDir, 'cert.pem');
      fs.writeFileSync(keyFile, privateKeyPem);
      fs.writeFileSync(certFile, certificatePem);

      const cliEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'test',
        NODE_PATH: '',
        OUTPOST_UPDATES_PUBLISH_TOKEN: 'cli-bearer-token',
      };

      const { stdout: fpOut } = await execFileAsync(
        process.execPath,
        [
          SCRIPT_PATH,
          'put-fingerprint',
          '--base-url',
          baseUrl,
          '--allow-insecure-http',
          '--platform',
          'ios',
          '--fingerprint',
          'fp-cli-1',
          '--build-number',
          '40000010',
          '--native-git-sha',
          TEST_GIT_SHA,
          '--native-sequence',
          '1',
          '--uploaded-at',
          '2026-03-01T12:00:00Z',
          '--idempotency-key',
          'cli-fp-1',
        ],
        { encoding: 'utf8', env: cliEnv },
      );
      expect(JSON.parse(fpOut).status).toBe('updated');

      const { stdout: pubOut } = await execFileAsync(
        process.execPath,
        [
          SCRIPT_PATH,
          'publish',
          '--base-url',
          baseUrl,
          '--allow-insecure-http',
          '--export-dir',
          exportDir,
          '--platform',
          'ios',
          '--runtime-version',
          'fp-cli-1',
          '--git-sha',
          TEST_GIT_SHA,
          '--publish-sequence',
          '2',
          '--update-id',
          TEST_UPDATE_ID,
          '--created-at',
          TEST_CREATED_AT,
          '--private-key-file',
          keyFile,
          '--certificate-file',
          certFile,
          '--idempotency-key',
          'cli-pub-2',
        ],
        { encoding: 'utf8', env: cliEnv },
      );
      expect(JSON.parse(pubOut).status).toBe('published');

      // Also verify high-level publishExportedUpdate helper directly over real loopback HTTP
      const realHttpFetch: typeof fetch = (input, init) =>
        new Promise((resolve, reject) => {
          const url = new URL(String(input));
          const req = http.request(
            {
              hostname: url.hostname,
              port: url.port,
              path: url.pathname + url.search,
              method: init?.method ?? 'GET',
              headers: init?.headers as http.OutgoingHttpHeaders,
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () => {
                const body = Buffer.concat(chunks);
                resolve(
                  new Response(body, {
                    status: res.statusCode ?? 500,
                    headers: Object.entries(res.headers).flatMap(([k, v]) =>
                      v === undefined
                        ? []
                        : Array.isArray(v)
                          ? v.map((x) => [k, x] as [string, string])
                          : [[k, v] as [string, string]],
                    ),
                  }),
                );
              });
            },
          );
          req.on('error', reject);
          if (init?.body instanceof Buffer || init?.body instanceof Uint8Array) {
            req.write(init.body);
          } else if (typeof init?.body === 'string') {
            req.write(init.body);
          }
          req.end();
        });

      const helperRes = await publishExportedUpdate({
        baseUrl,
        token: 'cli-bearer-token',
        exportDir,
        platform: 'ios',
        runtimeVersion: 'fp-cli-1',
        gitSha: TEST_GIT_SHA,
        publishSequence: 2,
        updateId: TEST_UPDATE_ID,
        createdAt: TEST_CREATED_AT,
        privateKeyPem,
        certificatePem,
        idempotencyKey: 'helper-pub-2',
        allowInsecureHttp: true,
        fetchImpl: realHttpFetch,
      });
      expect(helperRes.status).toBe('published');

      expect(received[0]?.auth).toBe('Bearer cli-bearer-token');
      expect(received[0]?.idemp).toBe('cli-fp-1');
      expect(received[1]?.idemp).toBe('cli-pub-2');

      const { stdout: dsOut } = await execFileAsync(
        process.execPath,
        [SCRIPT_PATH, 'get-delivery-state', '--base-url', baseUrl, '--allow-insecure-http'],
        { encoding: 'utf8', env: cliEnv },
      );
      expect(JSON.parse(dsOut)).toEqual({});

      const badCmd = spawnSync(process.execPath, [SCRIPT_PATH, 'invalid-cmd'], {
        encoding: 'utf8',
      });
      expect(badCmd.status).toBe(2);
      expect(UpdatesClientError).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
