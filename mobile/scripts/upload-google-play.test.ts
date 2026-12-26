/** @jest-environment node */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseRetryAfterMs,
  uploadBundleToGooglePlay,
} from './upload-google-play.mjs';

interface MockResponseInit {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

function makeResponse({ status, body = {}, headers = {} }: MockResponseInit): Response {
  const normalizedHeaders = new Map(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
  const textBody = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name: string) {
        return normalizedHeaders.get(name.toLowerCase()) ?? null;
      },
    },
    async text() {
      return textBody;
    },
    async json() {
      return JSON.parse(textBody);
    },
  } as unknown as Response;
}

describe('mobile/scripts/upload-google-play.mjs', () => {
  let tmpDir: string;
  let serviceAccountPath: string;
  let aabPath: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-play-upload-'));
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    serviceAccountPath = path.join(tmpDir, 'sa.json');
    fs.writeFileSync(
      serviceAccountPath,
      JSON.stringify({
        client_email: 'ci@outpost-test.iam.gserviceaccount.com',
        private_key: privateKey,
        token_uri: 'https://oauth2.googleapis.com/token',
      }),
      'utf8',
    );
    aabPath = path.join(tmpDir, 'app-release.aab');
    fs.writeFileSync(aabPath, Buffer.from('fake-aab-bytes'));
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses numeric and HTTP-date Retry-After headers and clamps to maxDelayMs', () => {
    const now = Date.UTC(2026, 11, 26, 4, 0, 0);
    expect(parseRetryAfterMs('7', now, 60_000)).toBe(7_000);
    expect(parseRetryAfterMs('120', now, 60_000)).toBe(60_000);
    expect(parseRetryAfterMs('Sat, 26 Dec 2026 04:00:15 GMT', now, 60_000)).toBe(15_000);
    expect(parseRetryAfterMs('Sat, 26 Dec 2026 03:59:50 GMT', now, 60_000)).toBe(0);
    expect(parseRetryAfterMs('not-a-date', now, 60_000)).toBeNull();
    expect(parseRetryAfterMs(null, now, 60_000)).toBeNull();
  });

  it('retries transient HTTP 503 UNAVAILABLE on Play edit commit with exponential backoff and succeeds', async () => {
    const calls: string[] = [];
    const delays: number[] = [];
    let commitAttempts = 0;

    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      calls.push(`${init?.method ?? 'GET'} ${target}`);
      if (target === 'https://oauth2.googleapis.com/token') {
        return makeResponse({ status: 200, body: { access_token: 'tok-1' } });
      }
      if (target.endsWith('/edits') && init?.method === 'POST') {
        return makeResponse({ status: 200, body: { id: 'edit-1' } });
      }
      if (target.includes('/edits/edit-1/bundles?uploadType=media')) {
        return makeResponse({ status: 200, body: { versionCode: 29972276 } });
      }
      if (target.endsWith('/edits/edit-1/tracks/internal') && init?.method === 'PUT') {
        return makeResponse({ status: 200, body: {} });
      }
      if (target.endsWith('/edits/edit-1:commit') && init?.method === 'POST') {
        commitAttempts += 1;
        if (commitAttempts <= 2) {
          return makeResponse({
            status: 503,
            body: {
              error: {
                code: 503,
                message: 'The service is currently unavailable.',
                status: 'UNAVAILABLE',
              },
            },
          });
        }
        return makeResponse({ status: 200, body: { id: 'edit-1' } });
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${target}`);
    }) as typeof globalThis.fetch;

    const logs: string[] = [];
    const warnings: string[] = [];
    const result = await uploadBundleToGooglePlay({
      serviceAccountPath,
      packageName: 'org.tumbleweedlabs.outpost',
      aabPath,
      track: 'internal',
      releaseStatus: 'completed',
      appVersion: '0.1.0-beta.8',
      expectedVersionCode: '29972276',
      fetchImpl,
      sleep: async (ms) => {
        delays.push(ms);
      },
      baseDelayMs: 2_000,
      maxDelayMs: 60_000,
      log: (msg) => logs.push(msg),
      warn: (msg) => warnings.push(msg),
    });

    expect(result).toEqual({
      editId: 'edit-1',
      packageName: 'org.tumbleweedlabs.outpost',
      appVersion: '0.1.0-beta.8',
      versionCode: '29972276',
      track: 'internal',
      releaseStatus: 'completed',
    });
    expect(commitAttempts).toBe(3);
    expect(delays).toEqual([2_000, 4_000]);
    expect(warnings).toHaveLength(2);
    expect(logs).toEqual([
      'release-android.sh: uploaded org.tumbleweedlabs.outpost 0.1.0-beta.8 (29972276) to Google Play internal track (status=completed).',
    ]);
    expect(calls).toHaveLength(7);
  });

  it('recovers when a 503 commit actually succeeded server-side and retry returns 400 already committed', async () => {
    let editCounter = 0;
    let commitAttempts = 0;
    const deletedEdits: string[] = [];

    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === 'https://oauth2.googleapis.com/token') {
        return makeResponse({ status: 200, body: { access_token: 'tok-2' } });
      }
      if (target.endsWith('/edits') && init?.method === 'POST') {
        editCounter += 1;
        return makeResponse({ status: 200, body: { id: `edit-${editCounter}` } });
      }
      if (target.includes('/edits/edit-1/bundles?uploadType=media')) {
        return makeResponse({ status: 200, body: { versionCode: 29972276 } });
      }
      if (target.endsWith('/edits/edit-1/tracks/internal') && init?.method === 'PUT') {
        return makeResponse({ status: 200, body: {} });
      }
      if (target.endsWith('/edits/edit-1:commit') && init?.method === 'POST') {
        commitAttempts += 1;
        if (commitAttempts === 1) {
          return makeResponse({ status: 503, body: 'UNAVAILABLE' });
        }
        return makeResponse({ status: 400, body: 'This edit has already been committed' });
      }
      if (target.endsWith('/edits/edit-2/tracks/internal') && init?.method === 'GET') {
        return makeResponse({
          status: 200,
          body: {
            track: 'internal',
            releases: [{ status: 'completed', versionCodes: ['29972276'] }],
          },
        });
      }
      if (target.endsWith('/edits/edit-2') && init?.method === 'DELETE') {
        deletedEdits.push('edit-2');
        return makeResponse({ status: 204, body: '' });
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${target}`);
    }) as typeof globalThis.fetch;

    const result = await uploadBundleToGooglePlay({
      serviceAccountPath,
      packageName: 'org.tumbleweedlabs.outpost',
      aabPath,
      track: 'internal',
      releaseStatus: 'completed',
      appVersion: '0.1.0-beta.8',
      expectedVersionCode: '29972276',
      fetchImpl,
      sleep: async () => {},
      log: () => {},
      warn: () => {},
    });

    expect(result.versionCode).toBe('29972276');
    expect(deletedEdits).toEqual(['edit-2']);
  });

  it('throws if a 400 after transient 503 commit is NOT confirmed on the live internal track', async () => {
    let editCounter = 0;
    let commitAttempts = 0;

    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === 'https://oauth2.googleapis.com/token') {
        return makeResponse({ status: 200, body: { access_token: 'tok-3' } });
      }
      if (target.endsWith('/edits') && init?.method === 'POST') {
        editCounter += 1;
        return makeResponse({ status: 200, body: { id: `edit-${editCounter}` } });
      }
      if (target.includes('/edits/edit-1/bundles?uploadType=media')) {
        return makeResponse({ status: 200, body: { versionCode: 29972276 } });
      }
      if (target.endsWith('/edits/edit-1/tracks/internal') && init?.method === 'PUT') {
        return makeResponse({ status: 200, body: {} });
      }
      if (target.endsWith('/edits/edit-1:commit') && init?.method === 'POST') {
        commitAttempts += 1;
        return commitAttempts === 1
          ? makeResponse({ status: 503, body: 'UNAVAILABLE' })
          : makeResponse({ status: 400, body: 'Edit expired' });
      }
      if (target.endsWith('/edits/edit-2/tracks/internal') && init?.method === 'GET') {
        return makeResponse({
          status: 200,
          body: {
            track: 'internal',
            releases: [{ status: 'completed', versionCodes: ['29970000'] }],
          },
        });
      }
      if (target.endsWith('/edits/edit-2') && init?.method === 'DELETE') {
        return makeResponse({ status: 204, body: '' });
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${target}`);
    }) as typeof globalThis.fetch;

    await expect(
      uploadBundleToGooglePlay({
        serviceAccountPath,
        packageName: 'org.tumbleweedlabs.outpost',
        aabPath,
        track: 'internal',
        releaseStatus: 'completed',
        appVersion: '0.1.0-beta.8',
        expectedVersionCode: '29972276',
        fetchImpl,
        sleep: async () => {},
        log: () => {},
        warn: () => {},
      }),
    ).rejects.toThrow(/Failed to commit Play edit \(400\): Edit expired/);
  });

  it('honors Retry-After on HTTP 429 and fails immediately on non-retryable 403', async () => {
    const delays: number[] = [];
    let editAttempts = 0;

    const fetchImpl429 = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === 'https://oauth2.googleapis.com/token') {
        return makeResponse({ status: 200, body: { access_token: 'tok-4' } });
      }
      if (target.endsWith('/edits') && init?.method === 'POST') {
        editAttempts += 1;
        if (editAttempts === 1) {
          return makeResponse({
            status: 429,
            headers: { 'Retry-After': '9' },
            body: 'rate limited',
          });
        }
        return makeResponse({ status: 403, body: 'forbidden' });
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${target}`);
    }) as typeof globalThis.fetch;

    await expect(
      uploadBundleToGooglePlay({
        serviceAccountPath,
        packageName: 'org.tumbleweedlabs.outpost',
        aabPath,
        track: 'internal',
        releaseStatus: 'completed',
        appVersion: '0.1.0-beta.8',
        expectedVersionCode: '29972276',
        fetchImpl: fetchImpl429,
        sleep: async (ms) => {
          delays.push(ms);
        },
        log: () => {},
        warn: () => {},
      }),
    ).rejects.toThrow(/Failed to create Play edit \(403\): forbidden/);

    expect(editAttempts).toBe(2);
    expect(delays).toEqual([9_000]);
  });

  it('refuses non-internal tracks before making any network calls', async () => {
    const fetchImpl = jest.fn();
    await expect(
      uploadBundleToGooglePlay({
        serviceAccountPath,
        packageName: 'org.tumbleweedlabs.outpost',
        aabPath,
        track: 'production',
        releaseStatus: 'completed',
        appVersion: '0.1.0-beta.8',
        expectedVersionCode: '29972276',
        fetchImpl: fetchImpl as unknown as typeof globalThis.fetch,
      }),
    ).rejects.toThrow(/Refusing non-internal Google Play track "production"/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('recovers when bundle upload succeeds before a transient error and retries dropped response bodies', async () => {
    let bundleAttempts = 0;
    let tokenAttempts = 0;

    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === 'https://oauth2.googleapis.com/token') {
        tokenAttempts += 1;
        if (tokenAttempts === 1) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            async text() {
              throw new Error('socket hang up while reading body');
            },
          } as unknown as Response;
        }
        return makeResponse({ status: 200, body: { access_token: 'tok-5' } });
      }
      if (target.endsWith('/edits') && init?.method === 'POST') {
        return makeResponse({ status: 200, body: { id: 'edit-b1' } });
      }
      if (target.includes('/edits/edit-b1/bundles?uploadType=media') && init?.method === 'POST') {
        bundleAttempts += 1;
        if (bundleAttempts === 1) {
          throw new Error('ECONNRESET');
        }
        return makeResponse({ status: 403, body: 'Bundle versionCode already uploaded' });
      }
      if (target.endsWith('/edits/edit-b1/bundles') && init?.method === 'GET') {
        return makeResponse({
          status: 200,
          body: { bundles: [{ versionCode: 29972276 }] },
        });
      }
      if (target.endsWith('/edits/edit-b1/tracks/internal') && init?.method === 'PUT') {
        return makeResponse({ status: 200, body: {} });
      }
      if (target.endsWith('/edits/edit-b1:commit') && init?.method === 'POST') {
        return makeResponse({ status: 200, body: { id: 'edit-b1' } });
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${target}`);
    }) as typeof globalThis.fetch;

    const result = await uploadBundleToGooglePlay({
      serviceAccountPath,
      packageName: 'org.tumbleweedlabs.outpost',
      aabPath,
      track: 'internal',
      releaseStatus: 'completed',
      appVersion: '0.1.0-beta.9',
      expectedVersionCode: '29972276',
      fetchImpl,
      sleep: async () => {},
      log: () => {},
      warn: () => {},
    });

    expect(tokenAttempts).toBe(2);
    expect(bundleAttempts).toBe(2);
    expect(result.versionCode).toBe('29972276');
  });

  it('recovers when commit exhausts network errors if the versionCode is already live on the track', async () => {
    let editCounter = 0;
    let commitAttempts = 0;

    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === 'https://oauth2.googleapis.com/token') {
        return makeResponse({ status: 200, body: { access_token: 'tok-6' } });
      }
      if (target.endsWith('/edits') && init?.method === 'POST') {
        editCounter += 1;
        return makeResponse({ status: 200, body: { id: `edit-${editCounter}` } });
      }
      if (target.includes('/edits/edit-1/bundles?uploadType=media')) {
        return makeResponse({ status: 200, body: { versionCode: 29972276 } });
      }
      if (target.endsWith('/edits/edit-1/tracks/internal') && init?.method === 'PUT') {
        return makeResponse({ status: 200, body: {} });
      }
      if (target.endsWith('/edits/edit-1:commit') && init?.method === 'POST') {
        commitAttempts += 1;
        throw new Error('fetch failed: connection reset');
      }
      if (target.endsWith('/edits/edit-2/tracks/internal') && init?.method === 'GET') {
        return makeResponse({
          status: 200,
          body: {
            track: 'internal',
            releases: [{ status: 'completed', versionCodes: ['29972276'] }],
          },
        });
      }
      if (target.endsWith('/edits/edit-2') && init?.method === 'DELETE') {
        return makeResponse({ status: 204, body: '' });
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${target}`);
    }) as typeof globalThis.fetch;

    const result = await uploadBundleToGooglePlay({
      serviceAccountPath,
      packageName: 'org.tumbleweedlabs.outpost',
      aabPath,
      track: 'internal',
      releaseStatus: 'completed',
      appVersion: '0.1.0-beta.9',
      expectedVersionCode: '29972276',
      fetchImpl,
      maxAttempts: 3,
      sleep: async () => {},
      log: () => {},
      warn: () => {},
    });

    expect(commitAttempts).toBe(3);
    expect(result.versionCode).toBe('29972276');
  });

  it('throws after exhausting retries on persistent 503 commit when track is NOT updated', async () => {
    let editCounter = 0;
    let commitAttempts = 0;

    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === 'https://oauth2.googleapis.com/token') {
        return makeResponse({ status: 200, body: { access_token: 'tok-7' } });
      }
      if (target.endsWith('/edits') && init?.method === 'POST') {
        editCounter += 1;
        return makeResponse({ status: 200, body: { id: `edit-${editCounter}` } });
      }
      if (target.includes('/edits/edit-1/bundles?uploadType=media')) {
        return makeResponse({ status: 200, body: { versionCode: 29972276 } });
      }
      if (target.endsWith('/edits/edit-1/tracks/internal') && init?.method === 'PUT') {
        return makeResponse({ status: 200, body: {} });
      }
      if (target.endsWith('/edits/edit-1:commit') && init?.method === 'POST') {
        commitAttempts += 1;
        return makeResponse({ status: 503, body: 'UNAVAILABLE' });
      }
      if (target.endsWith('/edits/edit-2/tracks/internal') && init?.method === 'GET') {
        return makeResponse({
          status: 200,
          body: {
            track: 'internal',
            releases: [{ status: 'completed', versionCodes: ['29970000'] }],
          },
        });
      }
      if (target.endsWith('/edits/edit-2') && init?.method === 'DELETE') {
        return makeResponse({ status: 204, body: '' });
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${target}`);
    }) as typeof globalThis.fetch;

    await expect(
      uploadBundleToGooglePlay({
        serviceAccountPath,
        packageName: 'org.tumbleweedlabs.outpost',
        aabPath,
        track: 'internal',
        releaseStatus: 'completed',
        appVersion: '0.1.0-beta.9',
        expectedVersionCode: '29972276',
        fetchImpl,
        maxAttempts: 3,
        sleep: async () => {},
        log: () => {},
        warn: () => {},
      }),
    ).rejects.toThrow(/Failed to commit Play edit \(503\): UNAVAILABLE/);

    expect(commitAttempts).toBe(3);
  });
});
