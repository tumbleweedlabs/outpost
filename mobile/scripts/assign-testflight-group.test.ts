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

import {
  assignBuildToTestFlightGroup,
  createAppStoreConnectJwt,
  parseRetryAfterMs,
} from './assign-testflight-group.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = path.resolve(__dirname, 'assign-testflight-group.mjs');

interface StubRouteRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

interface StubRouteResponse {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

async function startStubAscServer(
  handler: (req: StubRouteRequest) => StubRouteResponse | Promise<StubRouteResponse>,
): Promise<{ readonly baseUrl: string; readonly close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    try {
      const response = await handler({
        method: req.method ?? 'GET',
        url,
        headers: req.headers,
        body,
      });
      const responseHeaders: Record<string, string> = {
        ...(response.headers ?? {}),
      };
      if (response.status === 204 || response.body === undefined) {
        res.writeHead(response.status, responseHeaders);
        res.end();
        return;
      }
      const payload =
        typeof response.body === 'string' ? response.body : JSON.stringify(response.body);
      if (!responseHeaders['content-type'] && !responseHeaders['Content-Type']) {
        responseHeaders['Content-Type'] = 'application/json';
      }
      res.writeHead(response.status, responseHeaders);
      res.end(payload);
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          errors: [{ detail: error instanceof Error ? error.message : String(error) }],
        }),
      );
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function verifyBearerEs256Jwt(
  authHeader: string | undefined,
  publicKeyPem: string,
  expectedKeyId: string,
  expectedIssuerId: string,
): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  expect(authHeader).toMatch(/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  const token = authHeader!.slice('Bearer '.length);
  const [headerB64, payloadB64, sigB64] = token.split('.');
  const header = JSON.parse(Buffer.from(headerB64!, 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(payloadB64!, 'base64url').toString('utf8'));
  const sigBytes = Buffer.from(sigB64!, 'base64url');
  // RFC 7515 ES256 requires raw 64-byte IEEE P1363 (r || s), never ASN.1 DER.
  expect(sigBytes.length).toBe(64);
  const valid = crypto.verify(
    'sha256',
    Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'),
    { key: publicKeyPem, dsaEncoding: 'ieee-p1363' },
    sigBytes,
  );
  expect(valid).toBe(true);
  expect(header).toEqual({ alg: 'ES256', kid: expectedKeyId, typ: 'JWT' });
  expect(payload.iss).toBe(expectedIssuerId);
  expect(payload.aud).toBe('appstoreconnect-v1');
  expect(typeof payload.iat).toBe('number');
  expect(typeof payload.exp).toBe('number');
  expect((payload.exp as number) - (payload.iat as number)).toBeGreaterThan(0);
  expect((payload.exp as number) - (payload.iat as number)).toBeLessThanOrEqual(1200);
  return { header, payload };
}

describe('mobile/scripts/assign-testflight-group.mjs', () => {
  let tmpDir: string;
  let privateKeyPem: string;
  let publicKeyPem: string;
  let keyPath: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-asc-tf-'));
    const pair = crypto.generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    privateKeyPem = pair.privateKey;
    publicKeyPem = pair.publicKey;
    keyPath = path.join(tmpDir, 'AuthKey_TESTKEY123.p8');
    fs.writeFileSync(keyPath, privateKeyPem, { mode: 0o600 });
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('signs RFC 7515 ES256 IEEE-P1363 App Store Connect JWTs', () => {
    const token = createAppStoreConnectJwt({
      keyPem: privateKeyPem,
      keyId: 'TESTKEY123',
      issuerId: '11111111-2222-3333-4444-555555555555',
      nowSec: 1_750_000_000,
      lifetimeSec: 900,
    });
    const { payload } = verifyBearerEs256Jwt(
      `Bearer ${token}`,
      publicKeyPem,
      'TESTKEY123',
      '11111111-2222-3333-4444-555555555555',
    );
    expect(payload.iat).toBe(1_750_000_000);
    expect(payload.exp).toBe(1_750_000_900);
  });

  it('matches exact app, platform, marketingVersion, and buildNumber, assigns to an Internal Beta Group, and verifies membership', async () => {
    const assignedBuildIds = new Set<string>();
    const requests: string[] = [];

    const server = await startStubAscServer((req) => {
      verifyBearerEs256Jwt(req.headers.authorization, publicKeyPem, 'TESTKEY123', 'issuer-1');
      requests.push(`${req.method} ${req.url.pathname}${req.url.search}`);

      if (req.method === 'GET' && req.url.pathname === '/v1/apps') {
        expect(req.url.searchParams.get('filter[bundleId]')).toBe('com.tumbleweedlabs.outpost');
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'app-dev',
                type: 'apps',
                attributes: { bundleId: 'com.tumbleweedlabs.outpost.dev' },
              },
              {
                id: 'app-prod',
                type: 'apps',
                attributes: { bundleId: 'com.tumbleweedlabs.outpost' },
              },
            ],
          },
        };
      }

      if (req.method === 'GET' && req.url.pathname === '/v1/betaGroups') {
        expect(req.url.searchParams.get('filter[app]')).toBe('app-prod');
        expect(req.url.searchParams.get('filter[name]')).toBe('Dogfood');
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'group-dogfood',
                type: 'betaGroups',
                attributes: { name: 'Dogfood', isInternalGroup: true },
              },
            ],
          },
        };
      }

      if (req.method === 'GET' && req.url.pathname === '/v1/builds') {
        expect(req.url.searchParams.get('filter[app]')).toBe('app-prod');
        expect(req.url.searchParams.get('filter[version]')).toBe('40000100');
        expect(req.url.searchParams.get('filter[preReleaseVersion.version]')).toBe('0.1.0');
        expect(req.url.searchParams.get('filter[preReleaseVersion.platform]')).toBe('IOS');
        return {
          status: 200,
          body: {
            data: [
              // Same buildNumber under a different marketingVersion must be ignored!
              {
                id: 'build-other-marketing',
                type: 'builds',
                attributes: {
                  version: '40000100',
                  processingState: 'VALID',
                  usesNonExemptEncryption: false,
                },
                relationships: {
                  preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'prv-old' } },
                  buildBetaDetail: { data: { type: 'buildBetaDetails', id: 'bbd-old' } },
                },
              },
              {
                id: 'build-target',
                type: 'builds',
                attributes: {
                  version: '40000100',
                  processingState: 'VALID',
                  usesNonExemptEncryption: false,
                },
                relationships: {
                  preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'prv-target' } },
                  buildBetaDetail: { data: { type: 'buildBetaDetails', id: 'bbd-target' } },
                },
              },
            ],
            included: [
              {
                id: 'prv-old',
                type: 'preReleaseVersions',
                attributes: { version: '0.0.9', platform: 'IOS' },
              },
              {
                id: 'prv-target',
                type: 'preReleaseVersions',
                attributes: { version: '0.1.0', platform: 'IOS' },
              },
              {
                id: 'bbd-old',
                type: 'buildBetaDetails',
                attributes: { internalBuildState: 'IN_BETA_TESTING' },
              },
              {
                id: 'bbd-target',
                type: 'buildBetaDetails',
                attributes: { internalBuildState: 'READY_FOR_BETA_TESTING' },
              },
            ],
          },
        };
      }

      if (
        req.method === 'GET' &&
        req.url.pathname === '/v1/betaGroups/group-dogfood/relationships/builds'
      ) {
        return {
          status: 200,
          body: {
            data: [...assignedBuildIds].map((id) => ({ type: 'builds', id })),
          },
        };
      }

      if (
        req.method === 'POST' &&
        req.url.pathname === '/v1/betaGroups/group-dogfood/relationships/builds'
      ) {
        const parsed = JSON.parse(req.body);
        expect(parsed).toEqual({
          data: [{ type: 'builds', id: 'build-target' }],
        });
        assignedBuildIds.add('build-target');
        return { status: 204 };
      }

      throw new Error(`Unexpected request: ${req.method} ${req.url.pathname}`);
    });

    try {
      const result = await assignBuildToTestFlightGroup({
        keyPath,
        keyId: 'TESTKEY123',
        issuerId: 'issuer-1',
        bundleId: 'com.tumbleweedlabs.outpost',
        platform: 'IOS',
        marketingVersion: '0.1.0',
        buildNumber: '40000100',
        groupName: 'Dogfood',
        apiBaseUrl: server.baseUrl,
        sleep: async () => {},
        log: () => {},
        warn: () => {},
      });

      expect(result).toEqual({
        appId: 'app-prod',
        bundleId: 'com.tumbleweedlabs.outpost',
        platform: 'IOS',
        marketingVersion: '0.1.0',
        buildNumber: '40000100',
        buildId: 'build-target',
        groupId: 'group-dogfood',
        groupName: 'Dogfood',
        alreadyAssigned: false,
        verified: true,
        patchedExportCompliance: false,
      });
      expect(assignedBuildIds.has('build-target')).toBe(true);
      // Must verify membership after POST (GET before POST, POST, GET after POST).
      const membershipGets = requests.filter((r) =>
        r.startsWith('GET /v1/betaGroups/group-dogfood/relationships/builds'),
      );
      expect(membershipGets).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it('waits through absent, PROCESSING, MISSING_EXPORT_COMPLIANCE (PATCH), and IN_EXPORT_COMPLIANCE_REVIEW states and refreshes expired JWTs', async () => {
    let fakeNowMs = Date.UTC(2026, 11, 28, 12, 0, 0);
    const seenIats: number[] = [];
    const delays: number[] = [];
    let buildPollCount = 0;
    let patched = false;
    const assignedBuildIds = new Set<string>();

    const server = await startStubAscServer((req) => {
      const { payload } = verifyBearerEs256Jwt(
        req.headers.authorization,
        publicKeyPem,
        'TESTKEY123',
        'issuer-1',
      );
      seenIats.push(payload.iat as number);

      if (req.method === 'GET' && req.url.pathname === '/v1/apps') {
        return {
          status: 200,
          body: {
            data: [
              { id: 'app-1', type: 'apps', attributes: { bundleId: 'com.tumbleweedlabs.outpost' } },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/betaGroups') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'grp-rc',
                type: 'betaGroups',
                attributes: { name: 'Release Candidates', isInternalGroup: true },
              },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/builds') {
        buildPollCount += 1;
        if (buildPollCount === 1) {
          // Not yet visible in ASC after upload.
          return { status: 200, body: { data: [], included: [] } };
        }
        if (buildPollCount === 2) {
          return {
            status: 200,
            body: {
              data: [
                {
                  id: 'build-99',
                  type: 'builds',
                  attributes: {
                    version: '40000101',
                    processingState: 'PROCESSING',
                    usesNonExemptEncryption: null,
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
                  attributes: { version: '1.2.3', platform: 'IOS' },
                },
                {
                  id: 'bbd-1',
                  type: 'buildBetaDetails',
                  attributes: { internalBuildState: 'PROCESSING' },
                },
              ],
            },
          };
        }
        if (buildPollCount === 3) {
          return {
            status: 200,
            body: {
              data: [
                {
                  id: 'build-99',
                  type: 'builds',
                  attributes: {
                    version: '40000101',
                    processingState: 'VALID',
                    usesNonExemptEncryption: null,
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
                  attributes: { version: '1.2.3', platform: 'IOS' },
                },
                {
                  id: 'bbd-1',
                  type: 'buildBetaDetails',
                  attributes: { internalBuildState: 'MISSING_EXPORT_COMPLIANCE' },
                },
              ],
            },
          };
        }
        if (buildPollCount === 4) {
          expect(patched).toBe(true);
          return {
            status: 200,
            body: {
              data: [
                {
                  id: 'build-99',
                  type: 'builds',
                  attributes: {
                    version: '40000101',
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
                  attributes: { version: '1.2.3', platform: 'IOS' },
                },
                {
                  id: 'bbd-1',
                  type: 'buildBetaDetails',
                  attributes: { internalBuildState: 'IN_EXPORT_COMPLIANCE_REVIEW' },
                },
              ],
            },
          };
        }
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'build-99',
                type: 'builds',
                attributes: {
                  version: '40000101',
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
                attributes: { version: '1.2.3', platform: 'IOS' },
              },
              {
                id: 'bbd-1',
                type: 'buildBetaDetails',
                attributes: { internalBuildState: 'IN_BETA_TESTING' },
              },
            ],
          },
        };
      }
      if (req.method === 'PATCH' && req.url.pathname === '/v1/builds/build-99') {
        expect(JSON.parse(req.body)).toEqual({
          data: {
            type: 'builds',
            id: 'build-99',
            attributes: { usesNonExemptEncryption: false },
          },
        });
        patched = true;
        return { status: 200, body: { data: { id: 'build-99', type: 'builds' } } };
      }
      if (
        req.method === 'GET' &&
        req.url.pathname === '/v1/betaGroups/grp-rc/relationships/builds'
      ) {
        return {
          status: 200,
          body: { data: [...assignedBuildIds].map((id) => ({ type: 'builds', id })) },
        };
      }
      if (
        req.method === 'POST' &&
        req.url.pathname === '/v1/betaGroups/grp-rc/relationships/builds'
      ) {
        assignedBuildIds.add('build-99');
        return { status: 204 };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url.pathname}`);
    });

    try {
      const result = await assignBuildToTestFlightGroup({
        keyPath,
        keyId: 'TESTKEY123',
        issuerId: 'issuer-1',
        bundleId: 'com.tumbleweedlabs.outpost',
        marketingVersion: '1.2.3',
        buildNumber: 40000101,
        groupName: 'Release Candidates',
        apiBaseUrl: server.baseUrl,
        resolveExportCompliance: true,
        // Advance virtual clock by 400s per poll so token refreshes before 900s lifetime expires.
        pollIntervalMs: 400_000,
        maxWaitMs: 3_000_000,
        nowMs: () => fakeNowMs,
        sleep: async (ms) => {
          delays.push(ms);
          fakeNowMs += ms;
        },
        log: () => {},
        warn: () => {},
      });

      expect(result.patchedExportCompliance).toBe(true);
      expect(result.alreadyAssigned).toBe(false);
      expect(result.verified).toBe(true);
      expect(buildPollCount).toBe(5);
      expect(delays).toEqual([400_000, 400_000, 400_000, 400_000]);
      // Token must have been refreshed as fake clock crossed the JWT refresh window.
      expect(new Set(seenIats).size).toBeGreaterThan(1);
    } finally {
      await server.close();
    }
  });

  it('is idempotent when the build is already assigned on a paginated membership page', async () => {
    let postCount = 0;
    let baseUrl = '';

    const server = await startStubAscServer((req) => {
      if (req.method === 'GET' && req.url.pathname === '/v1/apps') {
        return {
          status: 200,
          body: {
            data: [
              { id: 'app-1', type: 'apps', attributes: { bundleId: 'com.tumbleweedlabs.outpost' } },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/betaGroups') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'grp-1',
                type: 'betaGroups',
                attributes: { name: 'Dogfood', isInternalGroup: true },
              },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/builds') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'build-already',
                type: 'builds',
                attributes: {
                  version: '40000200',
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
                attributes: { version: '0.2.0', platform: 'IOS' },
              },
              {
                id: 'bbd-1',
                type: 'buildBetaDetails',
                attributes: { internalBuildState: 'IN_BETA_TESTING' },
              },
            ],
          },
        };
      }
      if (
        req.method === 'GET' &&
        req.url.pathname === '/v1/betaGroups/grp-1/relationships/builds'
      ) {
        if (req.url.searchParams.get('cursor') === 'page2') {
          return {
            status: 200,
            body: { data: [{ type: 'builds', id: 'build-already' }] },
          };
        }
        return {
          status: 200,
          body: {
            data: [{ type: 'builds', id: 'build-older' }],
            links: { next: `${baseUrl}/v1/betaGroups/grp-1/relationships/builds?cursor=page2` },
          },
        };
      }
      if (req.method === 'POST') {
        postCount += 1;
        return { status: 204 };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url.pathname}`);
    });
    baseUrl = server.baseUrl;

    try {
      const result = await assignBuildToTestFlightGroup({
        keyPath,
        keyId: 'TESTKEY123',
        issuerId: 'issuer-1',
        bundleId: 'com.tumbleweedlabs.outpost',
        marketingVersion: '0.2.0',
        buildNumber: '40000200',
        groupName: 'Dogfood',
        apiBaseUrl: server.baseUrl,
        sleep: async () => {},
        log: () => {},
        warn: () => {},
      });

      expect(result.alreadyAssigned).toBe(true);
      expect(result.verified).toBe(true);
      expect(postCount).toBe(0);
    } finally {
      await server.close();
    }
  });

  it('refuses external beta groups (isInternalGroup !== true) and fails clearly on missing group', async () => {
    let buildsQueried = false;
    const server = await startStubAscServer((req) => {
      if (req.method === 'GET' && req.url.pathname === '/v1/apps') {
        return {
          status: 200,
          body: {
            data: [
              { id: 'app-1', type: 'apps', attributes: { bundleId: 'com.tumbleweedlabs.outpost' } },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/betaGroups') {
        const name = req.url.searchParams.get('filter[name]');
        if (name === 'Public Beta') {
          return {
            status: 200,
            body: {
              data: [
                {
                  id: 'grp-ext',
                  type: 'betaGroups',
                  attributes: { name: 'Public Beta', isInternalGroup: false },
                },
              ],
            },
          };
        }
        return { status: 200, body: { data: [] } };
      }
      if (req.url.pathname === '/v1/builds') {
        buildsQueried = true;
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url.pathname}`);
    });

    try {
      await expect(
        assignBuildToTestFlightGroup({
          keyPath,
          keyId: 'TESTKEY123',
          issuerId: 'issuer-1',
          bundleId: 'com.tumbleweedlabs.outpost',
          marketingVersion: '0.1.0',
          buildNumber: '40000100',
          groupName: 'Public Beta',
          apiBaseUrl: server.baseUrl,
          sleep: async () => {},
          log: () => {},
          warn: () => {},
        }),
      ).rejects.toThrow(/not an Internal Beta Group \(isInternalGroup=false\)/);

      await expect(
        assignBuildToTestFlightGroup({
          keyPath,
          keyId: 'TESTKEY123',
          issuerId: 'issuer-1',
          bundleId: 'com.tumbleweedlabs.outpost',
          marketingVersion: '0.1.0',
          buildNumber: '40000100',
          groupName: 'Nonexistent Group',
          apiBaseUrl: server.baseUrl,
          sleep: async () => {},
          log: () => {},
          warn: () => {},
        }),
      ).rejects.toThrow(/TestFlight beta group "Nonexistent Group" not found/);

      expect(buildsQueried).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('fails immediately on INVALID processingState or PROCESSING_EXCEPTION internalBuildState without sleeping', async () => {
    let sleepCalls = 0;
    let scenario: 'invalid' | 'exception' = 'invalid';

    const server = await startStubAscServer((req) => {
      if (req.method === 'GET' && req.url.pathname === '/v1/apps') {
        return {
          status: 200,
          body: {
            data: [
              { id: 'app-1', type: 'apps', attributes: { bundleId: 'com.tumbleweedlabs.outpost' } },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/betaGroups') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'grp-1',
                type: 'betaGroups',
                attributes: { name: 'Dogfood', isInternalGroup: true },
              },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/builds') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'build-bad',
                type: 'builds',
                attributes: {
                  version: '40000300',
                  processingState: scenario === 'invalid' ? 'INVALID' : 'VALID',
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
                attributes: { version: '0.1.0', platform: 'IOS' },
              },
              {
                id: 'bbd-1',
                type: 'buildBetaDetails',
                attributes: {
                  internalBuildState:
                    scenario === 'invalid' ? 'PROCESSING' : 'PROCESSING_EXCEPTION',
                },
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url.pathname}`);
    });

    try {
      await expect(
        assignBuildToTestFlightGroup({
          keyPath,
          keyId: 'TESTKEY123',
          issuerId: 'issuer-1',
          bundleId: 'com.tumbleweedlabs.outpost',
          marketingVersion: '0.1.0',
          buildNumber: '40000300',
          groupName: 'Dogfood',
          apiBaseUrl: server.baseUrl,
          sleep: async () => {
            sleepCalls += 1;
          },
          log: () => {},
          warn: () => {},
        }),
      ).rejects.toThrow(/terminal processingState "INVALID"/);

      scenario = 'exception';
      await expect(
        assignBuildToTestFlightGroup({
          keyPath,
          keyId: 'TESTKEY123',
          issuerId: 'issuer-1',
          bundleId: 'com.tumbleweedlabs.outpost',
          marketingVersion: '0.1.0',
          buildNumber: '40000300',
          groupName: 'Dogfood',
          apiBaseUrl: server.baseUrl,
          sleep: async () => {
            sleepCalls += 1;
          },
          log: () => {},
          warn: () => {},
        }),
      ).rejects.toThrow(/terminal internalBuildState "PROCESSING_EXCEPTION"/);

      expect(sleepCalls).toBe(0);
    } finally {
      await server.close();
    }
  });

  it('retries HTTP 429 with Retry-After and fails clearly if post-assignment membership verification never sees the build', async () => {
    const delays: number[] = [];
    let appsAttempts = 0;

    const server = await startStubAscServer((req) => {
      if (req.method === 'GET' && req.url.pathname === '/v1/apps') {
        appsAttempts += 1;
        if (appsAttempts === 1) {
          return {
            status: 429,
            headers: { 'Retry-After': '3' },
            body: { errors: [{ code: 'RATE_LIMIT', detail: 'Too many requests' }] },
          };
        }
        return {
          status: 200,
          body: {
            data: [
              { id: 'app-1', type: 'apps', attributes: { bundleId: 'com.tumbleweedlabs.outpost' } },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/betaGroups') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'grp-1',
                type: 'betaGroups',
                attributes: { name: 'Dogfood', isInternalGroup: true },
              },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/builds') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'build-ghost',
                type: 'builds',
                attributes: {
                  version: '40000400',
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
                attributes: { version: '0.1.0', platform: 'IOS' },
              },
              {
                id: 'bbd-1',
                type: 'buildBetaDetails',
                attributes: { internalBuildState: 'READY_FOR_BETA_TESTING' },
              },
            ],
          },
        };
      }
      if (
        req.method === 'GET' &&
        req.url.pathname === '/v1/betaGroups/grp-1/relationships/builds'
      ) {
        // Deliberately never returns build-ghost to test post-POST verification failure.
        return { status: 200, body: { data: [] } };
      }
      if (
        req.method === 'POST' &&
        req.url.pathname === '/v1/betaGroups/grp-1/relationships/builds'
      ) {
        return { status: 204 };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url.pathname}`);
    });

    try {
      await expect(
        assignBuildToTestFlightGroup({
          keyPath,
          keyId: 'TESTKEY123',
          issuerId: 'issuer-1',
          bundleId: 'com.tumbleweedlabs.outpost',
          marketingVersion: '0.1.0',
          buildNumber: '40000400',
          groupName: 'Dogfood',
          apiBaseUrl: server.baseUrl,
          verifyAttempts: 2,
          baseDelayMs: 500,
          pollIntervalMs: 500,
          sleep: async (ms) => {
            delays.push(ms);
          },
          log: () => {},
          warn: () => {},
        }),
      ).rejects.toThrow(/was not found in TestFlight group "Dogfood".*after assignment/);

      expect(appsAttempts).toBe(2);
      expect(delays).toEqual([3_000, 500]);
    } finally {
      await server.close();
    }
  });

  it('handles HTTP 409 conflict idempotently when build is already present and parses Retry-After cleanly', async () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0);
    expect(parseRetryAfterMs('5', now, 60_000)).toBe(5_000);
    expect(parseRetryAfterMs('120', now, 60_000)).toBe(60_000);
    expect(parseRetryAfterMs('Mon, 28 Dec 2026 12:00:12 GMT', now, 60_000)).toBe(12_000);
    expect(parseRetryAfterMs(null, now, 60_000)).toBeNull();

    let membershipReads = 0;
    const server = await startStubAscServer((req) => {
      if (req.method === 'GET' && req.url.pathname === '/v1/apps') {
        return {
          status: 200,
          body: {
            data: [
              { id: 'app-1', type: 'apps', attributes: { bundleId: 'com.tumbleweedlabs.outpost' } },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/betaGroups') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'grp-1',
                type: 'betaGroups',
                attributes: { name: 'Dogfood', isInternalGroup: true },
              },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/builds') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'build-race',
                type: 'builds',
                attributes: {
                  version: '40000500',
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
                attributes: { version: '0.1.0', platform: 'IOS' },
              },
              {
                id: 'bbd-1',
                type: 'buildBetaDetails',
                attributes: { internalBuildState: 'IN_BETA_TESTING' },
              },
            ],
          },
        };
      }
      if (
        req.method === 'GET' &&
        req.url.pathname === '/v1/betaGroups/grp-1/relationships/builds'
      ) {
        membershipReads += 1;
        // First read sees empty (before race), second read (after 409) sees build-race present.
        return {
          status: 200,
          body: {
            data: membershipReads >= 2 ? [{ type: 'builds', id: 'build-race' }] : [],
          },
        };
      }
      if (
        req.method === 'POST' &&
        req.url.pathname === '/v1/betaGroups/grp-1/relationships/builds'
      ) {
        return {
          status: 409,
          body: { errors: [{ code: 'ENTITY_ERROR', detail: 'Already added' }] },
        };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url.pathname}`);
    });

    try {
      const result = await assignBuildToTestFlightGroup({
        keyPath,
        keyId: 'TESTKEY123',
        issuerId: 'issuer-1',
        bundleId: 'com.tumbleweedlabs.outpost',
        marketingVersion: '0.1.0',
        buildNumber: '40000500',
        groupName: 'Dogfood',
        apiBaseUrl: server.baseUrl,
        sleep: async () => {},
        log: () => {},
        warn: () => {},
      });
      expect(result.alreadyAssigned).toBe(true);
      expect(result.verified).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('supports CLI execution against the stub App Store Connect HTTP server', async () => {
    const assigned = new Set<string>();
    const server = await startStubAscServer((req) => {
      if (req.method === 'GET' && req.url.pathname === '/v1/apps') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'app-cli',
                type: 'apps',
                attributes: { bundleId: 'com.tumbleweedlabs.outpost' },
              },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/betaGroups') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'grp-cli',
                type: 'betaGroups',
                attributes: { name: 'Dogfood', isInternalGroup: true },
              },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/builds') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'build-cli',
                type: 'builds',
                attributes: {
                  version: '40000600',
                  processingState: 'VALID',
                  usesNonExemptEncryption: false,
                },
                relationships: {
                  preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'prv-cli' } },
                  buildBetaDetail: { data: { type: 'buildBetaDetails', id: 'bbd-cli' } },
                },
              },
            ],
            included: [
              {
                id: 'prv-cli',
                type: 'preReleaseVersions',
                attributes: { version: '0.1.0', platform: 'IOS' },
              },
              {
                id: 'bbd-cli',
                type: 'buildBetaDetails',
                attributes: { internalBuildState: 'IN_BETA_TESTING' },
              },
            ],
          },
        };
      }
      if (
        req.method === 'GET' &&
        req.url.pathname === '/v1/betaGroups/grp-cli/relationships/builds'
      ) {
        return {
          status: 200,
          body: { data: [...assigned].map((id) => ({ type: 'builds', id })) },
        };
      }
      if (
        req.method === 'POST' &&
        req.url.pathname === '/v1/betaGroups/grp-cli/relationships/builds'
      ) {
        assigned.add('build-cli');
        return { status: 204 };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url.pathname}`);
    });

    try {
      const ok = await execFileAsync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--key-path',
          keyPath,
          '--key-id',
          'TESTKEY123',
          '--issuer-id',
          'issuer-cli',
          '--bundle-id',
          'com.tumbleweedlabs.outpost',
          '--platform',
          'IOS',
          '--marketing-version',
          '0.1.0',
          '--build-number',
          '40000600',
          '--group-name',
          'Dogfood',
          '--api-base-url',
          server.baseUrl,
        ],
        { encoding: 'utf8' },
      );
      expect(ok.stdout).toMatch(/assigned and verified.*build-cli.*Dogfood/);
      expect(assigned.has('build-cli')).toBe(true);

      let badArgsCode: number | undefined;
      try {
        await execFileAsync(process.execPath, [SCRIPT_PATH, '--unknown-flag'], {
          encoding: 'utf8',
        });
      } catch (err) {
        badArgsCode = (err as { code?: number }).code;
      }
      expect(badArgsCode).toBe(2);

      let badBuildNumCode: number | undefined;
      try {
        await execFileAsync(
          process.execPath,
          [
            SCRIPT_PATH,
            '--key-path',
            keyPath,
            '--key-id',
            'TESTKEY123',
            '--issuer-id',
            'issuer-cli',
            '--bundle-id',
            'com.tumbleweedlabs.outpost',
            '--marketing-version',
            '0.1.0',
            '--build-number',
            '0abc',
            '--group-name',
            'Dogfood',
          ],
          { encoding: 'utf8' },
        );
      } catch (err) {
        badBuildNumCode = (err as { code?: number }).code;
      }
      expect(badBuildNumCode).toBe(2);
    } finally {
      await server.close();
    }
  });

  it('fails immediately on unresolvable MISSING_EXPORT_COMPLIANCE (null without opt-in or true) and polls cleanly when usesNonExemptEncryption=false', async () => {
    let sleepCalls = 0;
    let patchCalls = 0;
    let mode: 'null-default' | 'true-blocked' | 'false-clearing' = 'null-default';
    let pollCount = 0;
    const assigned = new Set<string>();

    const server = await startStubAscServer((req) => {
      if (req.method === 'GET' && req.url.pathname === '/v1/apps') {
        return {
          status: 200,
          body: {
            data: [
              { id: 'app-1', type: 'apps', attributes: { bundleId: 'com.tumbleweedlabs.outpost' } },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/betaGroups') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'grp-1',
                type: 'betaGroups',
                attributes: { name: 'Dogfood', isInternalGroup: true },
              },
            ],
          },
        };
      }
      if (req.method === 'PATCH') {
        patchCalls += 1;
        return { status: 200, body: {} };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/builds') {
        pollCount += 1;
        if (mode === 'null-default') {
          return {
            status: 200,
            body: {
              data: [
                {
                  id: 'build-ec',
                  type: 'builds',
                  attributes: {
                    version: '40000800',
                    processingState: 'VALID',
                    usesNonExemptEncryption: null,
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
                  attributes: { version: '0.1.0', platform: 'IOS' },
                },
                {
                  id: 'bbd-1',
                  type: 'buildBetaDetails',
                  attributes: { internalBuildState: 'MISSING_EXPORT_COMPLIANCE' },
                },
              ],
            },
          };
        }
        if (mode === 'true-blocked') {
          return {
            status: 200,
            body: {
              data: [
                {
                  id: 'build-ec',
                  type: 'builds',
                  attributes: {
                    version: '40000800',
                    processingState: 'VALID',
                    usesNonExemptEncryption: true,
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
                  attributes: { version: '0.1.0', platform: 'IOS' },
                },
                {
                  id: 'bbd-1',
                  type: 'buildBetaDetails',
                  attributes: { internalBuildState: 'MISSING_EXPORT_COMPLIANCE' },
                },
              ],
            },
          };
        }
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'build-ec',
                type: 'builds',
                attributes: {
                  version: '40000800',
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
                attributes: { version: '0.1.0', platform: 'IOS' },
              },
              {
                id: 'bbd-1',
                type: 'buildBetaDetails',
                attributes: {
                  internalBuildState:
                    pollCount === 1 ? 'MISSING_EXPORT_COMPLIANCE' : 'IN_BETA_TESTING',
                },
              },
            ],
          },
        };
      }
      if (
        req.method === 'GET' &&
        req.url.pathname === '/v1/betaGroups/grp-1/relationships/builds'
      ) {
        return {
          status: 200,
          body: { data: [...assigned].map((id) => ({ type: 'builds', id })) },
        };
      }
      if (
        req.method === 'POST' &&
        req.url.pathname === '/v1/betaGroups/grp-1/relationships/builds'
      ) {
        assigned.add('build-ec');
        return { status: 204 };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url.pathname}`);
    });

    try {
      await expect(
        assignBuildToTestFlightGroup({
          keyPath,
          keyId: 'TESTKEY123',
          issuerId: 'issuer-1',
          bundleId: 'com.tumbleweedlabs.outpost',
          marketingVersion: '0.1.0',
          buildNumber: '40000800',
          groupName: 'Dogfood',
          apiBaseUrl: server.baseUrl,
          sleep: async () => {
            sleepCalls += 1;
          },
          log: () => {},
          warn: () => {},
        }),
      ).rejects.toThrow(/ITSAppUsesNonExemptEncryption=false/);

      mode = 'true-blocked';
      await expect(
        assignBuildToTestFlightGroup({
          keyPath,
          keyId: 'TESTKEY123',
          issuerId: 'issuer-1',
          bundleId: 'com.tumbleweedlabs.outpost',
          marketingVersion: '0.1.0',
          buildNumber: '40000800',
          groupName: 'Dogfood',
          apiBaseUrl: server.baseUrl,
          resolveExportCompliance: true,
          sleep: async () => {
            sleepCalls += 1;
          },
          log: () => {},
          warn: () => {},
        }),
      ).rejects.toThrow(/usesNonExemptEncryption=true.*ITSAppUsesNonExemptEncryption=false/);

      expect(sleepCalls).toBe(0);
      expect(patchCalls).toBe(0);

      // When Apple has already read usesNonExemptEncryption=false from Info.plist,
      // polling waits cleanly through transient MISSING_EXPORT_COMPLIANCE without PATCHing.
      mode = 'false-clearing';
      pollCount = 0;
      const result = await assignBuildToTestFlightGroup({
        keyPath,
        keyId: 'TESTKEY123',
        issuerId: 'issuer-1',
        bundleId: 'com.tumbleweedlabs.outpost',
        marketingVersion: '0.1.0',
        buildNumber: '40000800',
        groupName: 'Dogfood',
        apiBaseUrl: server.baseUrl,
        sleep: async () => {
          sleepCalls += 1;
        },
        log: () => {},
        warn: () => {},
      });
      expect(result.verified).toBe(true);
      expect(result.patchedExportCompliance).toBe(false);
      expect(patchCalls).toBe(0);
      expect(sleepCalls).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('rejects malformed buildNumber before making any network requests', async () => {
    const fetchCalls: string[] = [];
    await expect(
      assignBuildToTestFlightGroup({
        keyPem: privateKeyPem,
        keyId: 'TESTKEY123',
        issuerId: 'issuer-1',
        bundleId: 'com.tumbleweedlabs.outpost',
        marketingVersion: '0.1.0',
        buildNumber: '0042',
        groupName: 'Dogfood',
        fetchImpl: async (url) => {
          fetchCalls.push(url);
          return {
            ok: true,
            status: 200,
            async text() {
              return '{}';
            },
          };
        },
      }),
    ).rejects.toThrow(/Invalid buildNumber "0042"/);
    expect(fetchCalls).toHaveLength(0);
  });

  it('ignores wrong-platform builds, times out cleanly when processing stalls, and rejects non-HTTPS remote apiBaseUrl', async () => {
    await expect(
      assignBuildToTestFlightGroup({
        keyPath,
        keyId: 'TESTKEY123',
        issuerId: 'issuer-1',
        bundleId: 'com.tumbleweedlabs.outpost',
        marketingVersion: '0.1.0',
        buildNumber: '40000700',
        groupName: 'Dogfood',
        apiBaseUrl: 'http://api.appstoreconnect.apple.com',
        sleep: async () => {},
        log: () => {},
        warn: () => {},
      }),
    ).rejects.toThrow(/must use HTTPS/);

    let fakeNowMs = 1_000_000;
    const server = await startStubAscServer((req) => {
      if (req.method === 'GET' && req.url.pathname === '/v1/apps') {
        return {
          status: 200,
          body: {
            data: [
              { id: 'app-1', type: 'apps', attributes: { bundleId: 'com.tumbleweedlabs.outpost' } },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/betaGroups') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'grp-1',
                type: 'betaGroups',
                attributes: { name: 'Dogfood', isInternalGroup: true },
              },
            ],
          },
        };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/builds') {
        // Only a MAC_OS build matches version+buildNumber; IOS build never appears.
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'build-macos',
                type: 'builds',
                attributes: {
                  version: '40000700',
                  processingState: 'VALID',
                  usesNonExemptEncryption: false,
                },
                relationships: {
                  preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'prv-mac' } },
                },
              },
            ],
            included: [
              {
                id: 'prv-mac',
                type: 'preReleaseVersions',
                attributes: { version: '0.1.0', platform: 'MAC_OS' },
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url.pathname}`);
    });

    try {
      await expect(
        assignBuildToTestFlightGroup({
          keyPath,
          keyId: 'TESTKEY123',
          issuerId: 'issuer-1',
          bundleId: 'com.tumbleweedlabs.outpost',
          platform: 'IOS',
          marketingVersion: '0.1.0',
          buildNumber: '40000700',
          groupName: 'Dogfood',
          apiBaseUrl: server.baseUrl,
          pollIntervalMs: 10_000,
          maxWaitMs: 25_000,
          nowMs: () => fakeNowMs,
          sleep: async (ms) => {
            fakeNowMs += ms;
          },
          log: () => {},
          warn: () => {},
        }),
      ).rejects.toThrow(/Timed out.*build not yet visible/);
    } finally {
      await server.close();
    }
  });
});
