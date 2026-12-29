#!/usr/bin/env node
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const RETRYABLE_HTTP_STATUSES = Object.freeze([408, 429, 500, 502, 503, 504]);
const RETRYABLE_STATUS_SET = new Set(RETRYABLE_HTTP_STATUSES);

export const PLAY_UPLOAD_CHANNELS = Object.freeze(['dogfood', 'release']);
export const DOGFOOD_PLAY_TRACK = 'internal';
export const FORBIDDEN_RELEASE_PLAY_TRACKS = Object.freeze(['internal', 'production', 'beta']);
export const PLAY_RELEASE_STATUSES = Object.freeze(['completed', 'draft']);

const INVALID_TRACK_PUNCTUATION_PATTERN = /[/\\?#%:]/;

function hasAsciiControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function assertValidTrackName(track, label = 'Google Play track') {
  if (typeof track !== 'string' || track.length === 0) {
    throw new Error(`Missing required ${label}.`);
  }
  if (track.trim() !== track) {
    throw new Error(`Invalid ${label} "${track}": must not have leading or trailing whitespace.`);
  }
  if (
    INVALID_TRACK_PUNCTUATION_PATTERN.test(track) ||
    hasAsciiControlChar(track) ||
    track.includes('..')
  ) {
    throw new Error(
      `Invalid ${label} "${track}": contains forbidden path, control, or form-factor prefix (":") characters.`,
    );
  }
}

export function validateGooglePlayReleaseStatus(releaseStatus) {
  if (typeof releaseStatus !== 'string' || !PLAY_RELEASE_STATUSES.includes(releaseStatus)) {
    throw new Error(
      `Invalid Google Play releaseStatus "${String(releaseStatus)}": expected "completed" or "draft".`,
    );
  }
  return releaseStatus;
}

export function validateGooglePlayChannelTrack({ channel, track, allowedReleaseTracks } = {}) {
  if (typeof channel !== 'string' || !PLAY_UPLOAD_CHANNELS.includes(channel)) {
    throw new Error(
      `Invalid Google Play upload channel "${String(channel)}": expected "dogfood" or "release".`,
    );
  }

  assertValidTrackName(track, 'Google Play track');

  const loweredTrack = track.toLowerCase();
  if (loweredTrack === 'production') {
    throw new Error(
      `Refusing forbidden Google Play "production" track (channel="${channel}", track="${track}").`,
    );
  }
  if (loweredTrack === 'beta') {
    throw new Error(
      `Refusing forbidden Google Play Open Testing "beta" track (channel="${channel}", track="${track}"); use "internal" for dogfood or a Closed Testing RC track for release.`,
    );
  }

  if (channel === 'dogfood') {
    if (track !== DOGFOOD_PLAY_TRACK) {
      throw new Error(
        `Channel "dogfood" only allows Google Play track "${DOGFOOD_PLAY_TRACK}" (got "${track}").`,
      );
    }
    return { channel, track };
  }

  if (loweredTrack === DOGFOOD_PLAY_TRACK) {
    throw new Error(
      `Refusing Google Play track "${track}" for channel "release": "${DOGFOOD_PLAY_TRACK}" is reserved strictly for dogfood builds; configure a Closed Testing RC track such as "alpha".`,
    );
  }

  if (!Array.isArray(allowedReleaseTracks) || allowedReleaseTracks.length === 0) {
    throw new Error(
      'Channel "release" requires a non-empty configured Closed Testing track allowlist (allowedReleaseTracks / --allowed-release-track).',
    );
  }
  for (const candidate of allowedReleaseTracks) {
    assertValidTrackName(candidate, 'configured release track allowlist entry');
    const loweredCandidate = candidate.toLowerCase();
    if (FORBIDDEN_RELEASE_PLAY_TRACKS.includes(loweredCandidate)) {
      throw new Error(
        `Configured release track allowlist cannot contain forbidden track "${candidate}".`,
      );
    }
  }
  if (!allowedReleaseTracks.includes(track)) {
    throw new Error(
      `Google Play track "${track}" is not in the configured release Closed Testing track allowlist (${allowedReleaseTracks.join(', ')}).`,
    );
  }

  return { channel, track };
}

export function parseRetryAfterMs(headerValue, nowMs = Date.now(), maxDelayMs = 60_000) {
  if (!headerValue || typeof headerValue !== 'string') {
    return null;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, maxDelayMs);
    }
  }
  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    return Math.min(Math.max(0, parsedDateMs - nowMs), maxDelayMs);
  }
  return null;
}

function computeBackoffMs(attempt, baseDelayMs, maxDelayMs, retryAfterHeader, nowMs) {
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader, nowMs, maxDelayMs);
  if (retryAfterMs !== null) {
    return retryAfterMs;
  }
  const exp = baseDelayMs * 2 ** Math.max(0, attempt - 1);
  return Math.min(exp, maxDelayMs);
}

async function defaultSleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(
  stepName,
  requestFn,
  {
    maxAttempts = 6,
    baseDelayMs = 2_000,
    maxDelayMs = 60_000,
    sleep = defaultSleep,
    nowMs = () => Date.now(),
    warn = (msg) => console.error(msg),
    onRetryableFailure,
  } = {},
) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let response;
    let bodyText = '';
    try {
      response = await requestFn();
      bodyText = await response.text();
    } catch (err) {
      onRetryableFailure?.();
      if (attempt >= maxAttempts) {
        throw new Error(
          `${stepName} failed after ${attempt} attempt(s): ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
      const delayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs, null, nowMs());
      warn(
        `upload-google-play: ${stepName} network error on attempt ${attempt}/${maxAttempts} (${err instanceof Error ? err.message : String(err)}); retrying in ${delayMs}ms.`,
      );
      await sleep(delayMs);
      continue;
    }

    if (response.ok) {
      return { response, bodyText };
    }

    if (RETRYABLE_STATUS_SET.has(response.status)) {
      onRetryableFailure?.();
      if (attempt < maxAttempts) {
        const retryAfter = response.headers?.get?.('retry-after') ?? null;
        const delayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs, retryAfter, nowMs());
        warn(
          `upload-google-play: ${stepName} returned HTTP ${response.status} on attempt ${attempt}/${maxAttempts}; retrying in ${delayMs}ms.`,
        );
        await sleep(delayMs);
        continue;
      }
    }

    return { response, bodyText };
  }

  throw new Error(`${stepName} failed unexpectedly without returning a response`);
}

function parseJsonBody(bodyText, stepName) {
  try {
    return JSON.parse(bodyText);
  } catch (err) {
    throw new Error(
      `${stepName} returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

function buildServiceAccountAssertion(sa, tokenUri, nowSec) {
  const b64url = (input) => Buffer.from(input).toString('base64url');
  const jwtHeader = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const jwtClaim = b64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/androidpublisher',
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );
  const signingInput = `${jwtHeader}.${jwtClaim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  const signature = signer.sign(sa.private_key, 'base64url');
  return `${signingInput}.${signature}`;
}

async function verifyVersionCodeCommittedOnTrack({
  apiBase,
  authHeaders,
  track,
  expectedVersionCode,
  releaseStatus,
  fetchImpl,
  retryOpts,
}) {
  let editAttempt;
  try {
    editAttempt = await fetchWithRetry(
      'create verification Play edit',
      () =>
        fetchImpl(`${apiBase}/edits`, {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Type': 'application/json' },
          body: '{}',
        }),
      retryOpts,
    );
  } catch {
    return false;
  }
  if (!editAttempt.response.ok) {
    return false;
  }
  const { id: verifyEditId } = parseJsonBody(editAttempt.bodyText, 'create verification Play edit');
  if (!verifyEditId) {
    return false;
  }

  try {
    const trackAttempt = await fetchWithRetry(
      `read Play "${track}" track for verification`,
      () =>
        fetchImpl(
          `${apiBase}/edits/${encodeURIComponent(verifyEditId)}/tracks/${encodeURIComponent(track)}`,
          {
            method: 'GET',
            headers: authHeaders,
          },
        ),
      retryOpts,
    );
    if (!trackAttempt.response.ok) {
      return false;
    }
    const trackData = parseJsonBody(
      trackAttempt.bodyText,
      `read Play "${track}" track for verification`,
    );
    const releases = Array.isArray(trackData?.releases) ? trackData.releases : [];
    return releases.some(
      (release) =>
        release &&
        release.status === releaseStatus &&
        Array.isArray(release.versionCodes) &&
        release.versionCodes.map(String).includes(String(expectedVersionCode)),
    );
  } catch {
    return false;
  } finally {
    try {
      await fetchImpl(`${apiBase}/edits/${encodeURIComponent(verifyEditId)}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
    } catch {
      // Best-effort cleanup of the read-only verification edit.
    }
  }
}

export async function uploadBundleToGooglePlay({
  serviceAccountPath,
  packageName,
  aabPath,
  channel,
  track,
  allowedReleaseTracks,
  releaseStatus,
  appVersion,
  expectedVersionCode,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  nowMs = () => Date.now(),
  maxAttempts = 6,
  baseDelayMs = 2_000,
  maxDelayMs = 60_000,
  log = (msg) => console.log(msg),
  warn = (msg) => console.error(msg),
}) {
  validateGooglePlayChannelTrack({ channel, track, allowedReleaseTracks });
  validateGooglePlayReleaseStatus(releaseStatus);

  const sa = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));
  if (!sa.client_email || !sa.private_key) {
    throw new Error('Google Play service account JSON is missing client_email or private_key');
  }

  const retryOpts = { maxAttempts, baseDelayMs, maxDelayMs, sleep, nowMs, warn };
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const assertion = buildServiceAccountAssertion(sa, tokenUri, Math.floor(nowMs() / 1000));

  const tokenAttempt = await fetchWithRetry(
    'Google OAuth token exchange',
    () =>
      fetchImpl(tokenUri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }),
      }),
    retryOpts,
  );
  if (!tokenAttempt.response.ok) {
    throw new Error(
      `Google OAuth token exchange failed (${tokenAttempt.response.status}): ${tokenAttempt.bodyText}`,
    );
  }
  const { access_token: accessToken } = parseJsonBody(
    tokenAttempt.bodyText,
    'Google OAuth token exchange',
  );
  if (!accessToken) {
    throw new Error('Google OAuth token response did not include access_token');
  }

  const apiBase = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}`;
  const uploadBase = `https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/${encodeURIComponent(packageName)}`;
  const authHeaders = { Authorization: `Bearer ${accessToken}` };

  const editAttempt = await fetchWithRetry(
    'create Play edit',
    () =>
      fetchImpl(`${apiBase}/edits`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: '{}',
      }),
    retryOpts,
  );
  if (!editAttempt.response.ok) {
    throw new Error(
      `Failed to create Play edit (${editAttempt.response.status}): ${editAttempt.bodyText}`,
    );
  }
  const { id: editId } = parseJsonBody(editAttempt.bodyText, 'create Play edit');

  const aabBytes = fs.readFileSync(aabPath);
  let hadTransientBundleError = false;
  let bundleAttempt = null;
  let bundleErr = null;
  try {
    bundleAttempt = await fetchWithRetry(
      'upload .aab bundle',
      () =>
        fetchImpl(
          `${uploadBase}/edits/${encodeURIComponent(editId)}/bundles?uploadType=media`,
          {
            method: 'POST',
            headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
            body: aabBytes,
          },
        ),
      {
        ...retryOpts,
        onRetryableFailure: () => {
          hadTransientBundleError = true;
        },
      },
    );
  } catch (err) {
    bundleErr = err;
  }

  let uploadedVersionCode;
  if (bundleAttempt?.response.ok) {
    const bundleData = parseJsonBody(bundleAttempt.bodyText, 'upload .aab bundle');
    uploadedVersionCode = String(bundleData.versionCode);
  } else if (hadTransientBundleError) {
    try {
      const listAttempt = await fetchWithRetry(
        'list uploaded Play bundles after transient upload error',
        () =>
          fetchImpl(`${apiBase}/edits/${encodeURIComponent(editId)}/bundles`, {
            method: 'GET',
            headers: authHeaders,
          }),
        retryOpts,
      );
      if (listAttempt.response.ok) {
        const listData = parseJsonBody(
          listAttempt.bodyText,
          'list uploaded Play bundles after transient upload error',
        );
        const bundles = Array.isArray(listData?.bundles) ? listData.bundles : [];
        const matching = bundles.find(
          (bundle) => bundle && String(bundle.versionCode) === String(expectedVersionCode),
        );
        if (matching) {
          uploadedVersionCode = String(matching.versionCode);
          warn(
            `upload-google-play: .aab versionCode ${uploadedVersionCode} was already attached to edit ${editId} before transient error; continuing.`,
          );
        }
      }
    } catch {
      // Fall through to report the original bundle upload failure below.
    }
  }

  if (!uploadedVersionCode) {
    if (bundleErr) {
      throw bundleErr;
    }
    throw new Error(
      `Failed to upload .aab bundle (${bundleAttempt.response.status}): ${bundleAttempt.bodyText}`,
    );
  }

  if (uploadedVersionCode !== String(expectedVersionCode)) {
    throw new Error(
      `Uploaded bundle versionCode (${uploadedVersionCode}) !== expected (${expectedVersionCode})`,
    );
  }

  const trackAttempt = await fetchWithRetry(
    `update Play "${track}" track`,
    () =>
      fetchImpl(
        `${apiBase}/edits/${encodeURIComponent(editId)}/tracks/${encodeURIComponent(track)}`,
        {
          method: 'PUT',
          headers: { ...authHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            track,
            releases: [
              {
                name: `${appVersion} (${uploadedVersionCode})`,
                versionCodes: [uploadedVersionCode],
                status: releaseStatus,
              },
            ],
          }),
        },
      ),
    retryOpts,
  );
  if (!trackAttempt.response.ok) {
    throw new Error(
      `Failed to update Play "${track}" track (${trackAttempt.response.status}): ${trackAttempt.bodyText}`,
    );
  }

  let hadTransientCommitError = false;
  let commitAttempt = null;
  let commitErr = null;
  try {
    commitAttempt = await fetchWithRetry(
      'commit Play edit',
      () =>
        fetchImpl(`${apiBase}/edits/${encodeURIComponent(editId)}:commit`, {
          method: 'POST',
          headers: authHeaders,
        }),
      {
        ...retryOpts,
        onRetryableFailure: () => {
          hadTransientCommitError = true;
        },
      },
    );
  } catch (err) {
    commitErr = err;
  }

  if (!commitAttempt?.response.ok) {
    const alreadyCommitted =
      hadTransientCommitError &&
      (await verifyVersionCodeCommittedOnTrack({
        apiBase,
        authHeaders,
        track,
        expectedVersionCode: uploadedVersionCode,
        releaseStatus,
        fetchImpl,
        retryOpts,
      }));

    if (alreadyCommitted) {
      warn(
        `upload-google-play: Play edit ${editId} was already committed before transient error; verified versionCode ${uploadedVersionCode} on "${track}" track (status=${releaseStatus}).`,
      );
    } else if (commitErr) {
      throw commitErr;
    } else {
      throw new Error(
        `Failed to commit Play edit (${commitAttempt.response.status}): ${commitAttempt.bodyText}`,
      );
    }
  }

  log(
    `release-android.sh: uploaded ${packageName} ${appVersion} (${uploadedVersionCode}) to Google Play ${track} track (channel=${channel}, status=${releaseStatus}).`,
  );
  return {
    editId,
    packageName,
    appVersion,
    versionCode: uploadedVersionCode,
    channel,
    track,
    releaseStatus,
  };
}

function usage() {
  return [
    'Usage:',
    '  upload-google-play.mjs --service-account <path> --package-name <id> --aab <path> \\',
    '    --channel <dogfood|release> --track <track> [--allowed-release-track <track>] \\',
    '    --release-status <completed|draft> --app-version <version> --expected-version-code <int>',
    '  upload-google-play.mjs --validate-only --channel <dogfood|release> --track <track> \\',
    '    [--allowed-release-track <track>] [--release-status <completed|draft>]',
    '',
    'Channel-to-track allowlist:',
    '  dogfood -> internal (strictly)',
    '  release -> explicitly allowlisted Closed Testing RC track (--allowed-release-track required; forbids internal, beta, production, and form-factor prefixed tracks)',
  ].join('\n');
}

function parseCliArgs(argv) {
  const opts = {
    validateOnly: false,
    help: false,
    allowedReleaseTracks: undefined,
  };
  const singleValueFlags = {
    '--service-account': 'serviceAccountPath',
    '--package-name': 'packageName',
    '--aab': 'aabPath',
    '--channel': 'channel',
    '--track': 'track',
    '--release-status': 'releaseStatus',
    '--app-version': 'appVersion',
    '--expected-version-code': 'expectedVersionCode',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '--validate-only') {
      opts.validateOnly = true;
      continue;
    }

    const eqIndex = arg.indexOf('=');
    const flag = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
    const inlineValue = eqIndex >= 0 ? arg.slice(eqIndex + 1) : undefined;

    if (flag === '--allowed-release-track') {
      let value = inlineValue;
      if (value === undefined) {
        if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
          throw new Error('Missing value for --allowed-release-track');
        }
        value = argv[i + 1];
        i += 1;
      }
      if (!opts.allowedReleaseTracks) {
        opts.allowedReleaseTracks = [];
      }
      opts.allowedReleaseTracks.push(value);
      continue;
    }

    const prop = singleValueFlags[flag];
    if (prop) {
      if (opts[prop] !== undefined) {
        throw new Error(`Duplicate argument: ${flag}`);
      }
      let value = inlineValue;
      if (value === undefined) {
        if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
          throw new Error(`Missing value for ${flag}`);
        }
        value = argv[i + 1];
        i += 1;
      }
      opts[prop] = value;
      continue;
    }

    throw new Error(`Unexpected argument: ${arg}`);
  }

  return opts;
}

const isMainModule =
  process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(usage());
    process.exit(2);
  }

  if (opts.help) {
    console.log(usage());
    return;
  }

  if (opts.validateOnly) {
    validateGooglePlayChannelTrack({
      channel: opts.channel,
      track: opts.track,
      allowedReleaseTracks: opts.allowedReleaseTracks,
    });
    if (opts.releaseStatus !== undefined) {
      validateGooglePlayReleaseStatus(opts.releaseStatus);
    }
    return;
  }

  const requiredFlags = [
    ['--service-account', opts.serviceAccountPath],
    ['--package-name', opts.packageName],
    ['--aab', opts.aabPath],
    ['--channel', opts.channel],
    ['--track', opts.track],
    ['--release-status', opts.releaseStatus],
    ['--app-version', opts.appVersion],
    ['--expected-version-code', opts.expectedVersionCode],
  ];
  const missing = requiredFlags.filter(([, value]) => value === undefined).map(([flag]) => flag);
  if (missing.length > 0) {
    console.error(`Missing required option(s): ${missing.join(', ')}`);
    console.error(usage());
    process.exit(2);
  }

  await uploadBundleToGooglePlay({
    serviceAccountPath: opts.serviceAccountPath,
    packageName: opts.packageName,
    aabPath: opts.aabPath,
    channel: opts.channel,
    track: opts.track,
    allowedReleaseTracks: opts.allowedReleaseTracks,
    releaseStatus: opts.releaseStatus,
    appVersion: opts.appVersion,
    expectedVersionCode: opts.expectedVersionCode,
  });
}

if (isMainModule) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
