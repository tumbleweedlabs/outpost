/** @jest-environment node */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  type PlayReleaseStatus,
  parseRetryAfterMs,
  uploadBundleToGooglePlay,
  validateGooglePlayChannelTrack,
  validateGooglePlayReleaseStatus,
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
      channel: 'dogfood',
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
      channel: 'dogfood',
      track: 'internal',
      releaseStatus: 'completed',
    });
    expect(commitAttempts).toBe(3);
    expect(delays).toEqual([2_000, 4_000]);
    expect(warnings).toHaveLength(2);
    expect(logs).toEqual([
      'release-android.sh: uploaded org.tumbleweedlabs.outpost 0.1.0-beta.8 (29972276) to Google Play internal track (channel=dogfood, status=completed).',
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
      channel: 'dogfood',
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
        channel: 'dogfood',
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
        channel: 'dogfood',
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

  it('enforces the channel-to-track allowlist and rejects forbidden or mismatched pairs before any network calls', async () => {
    expect(validateGooglePlayChannelTrack({ channel: 'dogfood', track: 'internal' })).toEqual({
      channel: 'dogfood',
      track: 'internal',
    });
    expect(
      validateGooglePlayChannelTrack({
        channel: 'release',
        track: 'alpha',
        allowedReleaseTracks: ['alpha'],
      }),
    ).toEqual({
      channel: 'release',
      track: 'alpha',
    });
    expect(
      validateGooglePlayChannelTrack({
        channel: 'release',
        track: 'release-candidates',
        allowedReleaseTracks: ['release-candidates'],
      }),
    ).toEqual({
      channel: 'release',
      track: 'release-candidates',
    });
    expect(validateGooglePlayReleaseStatus('completed')).toBe('completed');
    expect(validateGooglePlayReleaseStatus('draft')).toBe('draft');

    const rejectedCases: {
      readonly label: string;
      readonly channel: unknown;
      readonly track: unknown;
      readonly allowedReleaseTracks?: readonly string[];
      readonly releaseStatus?: string;
      readonly pattern: RegExp;
    }[] = [
      {
        label: 'dogfood -> production',
        channel: 'dogfood',
        track: 'production',
        pattern: /production/i,
      },
      {
        label: 'release -> production',
        channel: 'release',
        track: 'production',
        allowedReleaseTracks: ['alpha'],
        pattern: /production/i,
      },
      {
        label: 'release -> Production (case-insensitive)',
        channel: 'release',
        track: 'Production',
        allowedReleaseTracks: ['alpha'],
        pattern: /production/i,
      },
      {
        label: 'release -> production even if placed in allowedReleaseTracks',
        channel: 'release',
        track: 'production',
        allowedReleaseTracks: ['production'],
        pattern: /production/i,
      },
      {
        label: 'release -> wear:production (form-factor prefixed track)',
        channel: 'release',
        track: 'wear:production',
        allowedReleaseTracks: ['wear:production'],
        pattern: /form-factor|:/i,
      },
      {
        label: 'dogfood -> automotive:internal (form-factor prefixed track)',
        channel: 'dogfood',
        track: 'automotive:internal',
        pattern: /form-factor|:/i,
      },
      {
        label: 'release -> tv:beta (form-factor prefixed track)',
        channel: 'release',
        track: 'tv:beta',
        allowedReleaseTracks: ['alpha'],
        pattern: /form-factor|:/i,
      },
      {
        label: 'release -> beta (open testing)',
        channel: 'release',
        track: 'beta',
        allowedReleaseTracks: ['alpha'],
        pattern: /beta/i,
      },
      {
        label: 'dogfood -> beta',
        channel: 'dogfood',
        track: 'beta',
        pattern: /beta/i,
      },
      {
        label: 'release -> internal',
        channel: 'release',
        track: 'internal',
        allowedReleaseTracks: ['alpha'],
        pattern: /internal/i,
      },
      {
        label: 'release -> Internal (case-insensitive)',
        channel: 'release',
        track: 'Internal',
        allowedReleaseTracks: ['alpha'],
        pattern: /internal/i,
      },
      {
        label: 'release -> internal even if placed in allowedReleaseTracks',
        channel: 'release',
        track: 'internal',
        allowedReleaseTracks: ['internal'],
        pattern: /internal/i,
      },
      {
        label: 'dogfood -> alpha',
        channel: 'dogfood',
        track: 'alpha',
        pattern: /dogfood.*internal/i,
      },
      {
        label: 'dogfood -> custom closed testing track',
        channel: 'dogfood',
        track: 'release-candidates',
        pattern: /dogfood.*internal/i,
      },
      {
        label: 'missing channel',
        channel: undefined,
        track: 'internal',
        pattern: /channel/i,
      },
      {
        label: 'empty channel',
        channel: '',
        track: 'internal',
        pattern: /channel/i,
      },
      {
        label: 'unknown channel (development)',
        channel: 'development',
        track: 'internal',
        pattern: /channel/i,
      },
      {
        label: 'missing track for release',
        channel: 'release',
        track: '',
        allowedReleaseTracks: ['alpha'],
        pattern: /track/i,
      },
      {
        label: 'missing track for dogfood',
        channel: 'dogfood',
        track: '',
        pattern: /track/i,
      },
      {
        label: 'untrimmed track',
        channel: 'dogfood',
        track: ' internal ',
        pattern: /track/i,
      },
      {
        label: 'path traversal track',
        channel: 'release',
        track: '../production',
        allowedReleaseTracks: ['alpha'],
        pattern: /track/i,
      },
      {
        label: 'release with omitted allowlist fails closed (typo guard)',
        channel: 'release',
        track: 'qa-typo',
        pattern: /allowlist/i,
      },
      {
        label: 'release track not in configured allowlist',
        channel: 'release',
        track: 'alpha',
        allowedReleaseTracks: ['release-candidates'],
        pattern: /allowlist/i,
      },
      {
        label: 'empty configured allowlist',
        channel: 'release',
        track: 'alpha',
        allowedReleaseTracks: [],
        pattern: /allowlist/i,
      },
      {
        label: 'invalid releaseStatus',
        channel: 'release',
        track: 'alpha',
        allowedReleaseTracks: ['alpha'],
        releaseStatus: 'inProgress',
        pattern: /releaseStatus|status/i,
      },
    ];

    const fetchImpl = jest.fn();
    for (const tc of rejectedCases) {
      await expect(
        uploadBundleToGooglePlay({
          serviceAccountPath,
          packageName: 'org.tumbleweedlabs.outpost',
          aabPath,
          channel: tc.channel as 'dogfood' | 'release',
          track: tc.track as string,
          allowedReleaseTracks: tc.allowedReleaseTracks,
          releaseStatus: (tc.releaseStatus ?? 'completed') as PlayReleaseStatus,
          appVersion: '0.1.0-beta.8',
          expectedVersionCode: '29972276',
          fetchImpl: fetchImpl as unknown as typeof globalThis.fetch,
        }),
      ).rejects.toThrow(tc.pattern);
    }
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
      channel: 'dogfood',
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
      channel: 'dogfood',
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
        channel: 'dogfood',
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

  it('uploads formal release builds to a configured Closed Testing RC track with draft status passthrough and commit retry verification', async () => {
    let editCounter = 0;
    let commitAttempts = 0;
    let putTrackBody: Record<string, unknown> | null = null;
    const deletedEdits: string[] = [];

    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === 'https://oauth2.googleapis.com/token') {
        return makeResponse({ status: 200, body: { access_token: 'tok-rc' } });
      }
      if (target.endsWith('/edits') && init?.method === 'POST') {
        editCounter += 1;
        return makeResponse({ status: 200, body: { id: `edit-${editCounter}` } });
      }
      if (target.includes('/edits/edit-1/bundles?uploadType=media')) {
        return makeResponse({ status: 200, body: { versionCode: 40000101 } });
      }
      if (target.endsWith('/edits/edit-1/tracks/release-candidates') && init?.method === 'PUT') {
        putTrackBody = JSON.parse(String(init.body));
        return makeResponse({ status: 200, body: {} });
      }
      if (target.endsWith('/edits/edit-1:commit') && init?.method === 'POST') {
        commitAttempts += 1;
        if (commitAttempts === 1) {
          return makeResponse({ status: 503, body: 'UNAVAILABLE' });
        }
        return makeResponse({ status: 400, body: 'Edit already committed' });
      }
      if (target.endsWith('/edits/edit-2/tracks/release-candidates') && init?.method === 'GET') {
        return makeResponse({
          status: 200,
          body: {
            track: 'release-candidates',
            releases: [{ status: 'draft', versionCodes: ['40000101'] }],
          },
        });
      }
      if (target.endsWith('/edits/edit-2') && init?.method === 'DELETE') {
        deletedEdits.push('edit-2');
        return makeResponse({ status: 204, body: '' });
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${target}`);
    }) as typeof globalThis.fetch;

    const logs: string[] = [];
    const result = await uploadBundleToGooglePlay({
      serviceAccountPath,
      packageName: 'com.tumbleweedlabs.outpost',
      aabPath,
      channel: 'release',
      track: 'release-candidates',
      allowedReleaseTracks: ['release-candidates'],
      releaseStatus: 'draft',
      appVersion: '1.2.0-rc.1',
      expectedVersionCode: '40000101',
      fetchImpl,
      sleep: async () => {},
      log: (msg) => logs.push(msg),
      warn: () => {},
    });

    expect(putTrackBody).toEqual({
      track: 'release-candidates',
      releases: [
        {
          name: '1.2.0-rc.1 (40000101)',
          versionCodes: ['40000101'],
          status: 'draft',
        },
      ],
    });
    expect(result).toEqual({
      editId: 'edit-1',
      packageName: 'com.tumbleweedlabs.outpost',
      appVersion: '1.2.0-rc.1',
      versionCode: '40000101',
      channel: 'release',
      track: 'release-candidates',
      releaseStatus: 'draft',
    });
    expect(deletedEdits).toEqual(['edit-2']);
    expect(logs).toEqual([
      'release-android.sh: uploaded com.tumbleweedlabs.outpost 1.2.0-rc.1 (40000101) to Google Play release-candidates track (channel=release, status=draft).',
    ]);
  });

  it('validates channel, track, allowlist, and status via CLI flags and rejects missing or legacy positional args', () => {
    const scriptPath = path.resolve(__dirname, 'upload-google-play.mjs');
    const runCli = (args: string[]) =>
      spawnSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8' });

    const okDogfood = runCli([
      '--validate-only',
      '--channel',
      'dogfood',
      '--track',
      'internal',
      '--release-status',
      'completed',
    ]);
    expect(okDogfood.status).toBe(0);

    const okRelease = runCli([
      '--validate-only',
      '--channel',
      'release',
      '--track',
      'alpha',
      '--allowed-release-track',
      'alpha',
      '--release-status',
      'draft',
    ]);
    expect(okRelease.status).toBe(0);

    const badReleaseInternal = runCli([
      '--validate-only',
      '--channel',
      'release',
      '--track',
      'internal',
      '--release-status',
      'completed',
    ]);
    expect(badReleaseInternal.status).toBe(1);
    expect(badReleaseInternal.stderr).toMatch(/internal/i);

    const badProduction = runCli([
      '--validate-only',
      '--channel',
      'release',
      '--track',
      'production',
      '--release-status',
      'completed',
    ]);
    expect(badProduction.status).toBe(1);
    expect(badProduction.stderr).toMatch(/production/i);

    const badDogfoodAlpha = runCli([
      '--validate-only',
      '--channel',
      'dogfood',
      '--track',
      'alpha',
      '--release-status',
      'completed',
    ]);
    expect(badDogfoodAlpha.status).toBe(1);
    expect(badDogfoodAlpha.stderr).toMatch(/dogfood/i);

    const badAllowlistOmitted = runCli([
      '--validate-only',
      '--channel',
      'release',
      '--track',
      'alpha',
      '--release-status',
      'completed',
    ]);
    expect(badAllowlistOmitted.status).toBe(1);
    expect(badAllowlistOmitted.stderr).toMatch(/allowlist/i);

    const badFormFactor = runCli([
      '--validate-only',
      '--channel',
      'release',
      '--track',
      'wear:production',
      '--allowed-release-track',
      'wear:production',
      '--release-status',
      'completed',
    ]);
    expect(badFormFactor.status).toBe(1);
    expect(badFormFactor.stderr).toMatch(/form-factor|:/i);

    const badAllowlistMismatch = runCli([
      '--validate-only',
      '--channel',
      'release',
      '--track',
      'alpha',
      '--allowed-release-track',
      'release-candidates',
      '--release-status',
      'completed',
    ]);
    expect(badAllowlistMismatch.status).toBe(1);
    expect(badAllowlistMismatch.stderr).toMatch(/allowlist/i);

    const legacyPositional = runCli([
      serviceAccountPath,
      'com.tumbleweedlabs.outpost',
      aabPath,
      'internal',
      'completed',
      '1.0.0',
      '40000101',
    ]);
    expect(legacyPositional.status).toBe(2);
    expect(legacyPositional.stderr).toMatch(/--channel/);
  });
});
