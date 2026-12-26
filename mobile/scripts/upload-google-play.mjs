#!/usr/bin/env node
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const RETRYABLE_HTTP_STATUSES = Object.freeze([408, 429, 500, 502, 503, 504]);
const RETRYABLE_STATUS_SET = new Set(RETRYABLE_HTTP_STATUSES);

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
  track,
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
  if (track !== 'internal') {
    throw new Error(`Refusing non-internal Google Play track "${track}"`);
  }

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
    `release-android.sh: uploaded ${packageName} ${appVersion} (${uploadedVersionCode}) to Google Play ${track} track (status=${releaseStatus}).`,
  );
  return {
    editId,
    packageName,
    appVersion,
    versionCode: uploadedVersionCode,
    track,
    releaseStatus,
  };
}

const isMainModule =
  process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;

async function main() {
  const [
    serviceAccountPath,
    packageName,
    aabPath,
    track,
    releaseStatus,
    appVersion,
    expectedVersionCode,
  ] = process.argv.slice(2);

  if (
    !serviceAccountPath ||
    !packageName ||
    !aabPath ||
    !track ||
    !releaseStatus ||
    !appVersion ||
    !expectedVersionCode
  ) {
    console.error(
      'Usage: upload-google-play.mjs <serviceAccountPath> <packageName> <aabPath> <track> <releaseStatus> <appVersion> <expectedVersionCode>',
    );
    process.exit(2);
  }

  await uploadBundleToGooglePlay({
    serviceAccountPath,
    packageName,
    aabPath,
    track,
    releaseStatus,
    appVersion,
    expectedVersionCode,
  });
}

if (isMainModule) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
