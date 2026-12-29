#!/usr/bin/env node
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { URL, pathToFileURL } from 'node:url';

import {
  DEFAULT_KEY_ID,
  buildSignedOtaBundle,
  isValidGitSha,
  isValidIdempotencyKey,
  isValidPlatform,
  isValidRfc3339Timestamp,
  isValidRuntimeVersion,
  isValidSha256Hex,
  isValidUuid,
} from './ota-signer.mjs';

export const RETRYABLE_HTTP_STATUSES = Object.freeze([408, 429, 500, 502, 503, 504]);
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_PUBLISH_TIMEOUT_MS = 120_000;
const RETRYABLE_STATUS_SET = new Set(RETRYABLE_HTTP_STATUSES);
const DELIVERY_KINDS = new Set(['ota', 'native']);

export class UpdatesClientError extends Error {
  constructor(message, { status = 0, errorCode = '', responseBody = '', cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'UpdatesClientError';
    this.status = status;
    this.errorCode = errorCode;
    this.responseBody = responseBody;
  }
}

export function parseRetryAfterMs(headerValue, nowMs = Date.now(), maxDelayMs = 30_000) {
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
  await new Promise((resolve) => globalThis.setTimeout(resolve, ms));
}

export function normalizeServiceOrigin(rawBaseUrl, allowInsecureHttp = false) {
  if (typeof rawBaseUrl !== 'string' || rawBaseUrl.trim().length === 0) {
    throw new Error('baseUrl is required');
  }
  let parsed;
  try {
    parsed = new URL(rawBaseUrl.trim());
  } catch (err) {
    throw new Error(
      `Invalid baseUrl "${rawBaseUrl}": ${err instanceof Error ? err.message : String(err)}`,
      {
        cause: err,
      },
    );
  }
  if (parsed.protocol === 'http:') {
    if (!allowInsecureHttp) {
      throw new Error(
        `baseUrl "${rawBaseUrl}" must use https (pass allowInsecureHttp only for local tests)`,
      );
    }
  } else if (parsed.protocol !== 'https:') {
    throw new Error(`Unsupported baseUrl scheme "${parsed.protocol}"`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error('baseUrl must not include query string or fragment');
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error(`baseUrl must point to the service root (got path "${parsed.pathname}")`);
  }
  return parsed.origin;
}

function requireToken(token) {
  if (typeof token !== 'string' || token.trim().length === 0) {
    throw new Error('Bearer token is required');
  }
  return token.trim();
}

function parseErrorBody(bodyText) {
  if (!bodyText) {
    return { errorCode: '', detail: '' };
  }
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed && typeof parsed === 'object') {
      const errorCode = typeof parsed.error === 'string' ? parsed.error : '';
      const message = typeof parsed.message === 'string' ? parsed.message : '';
      return { errorCode, detail: message || bodyText };
    }
  } catch {
    // Non-JSON error body; fall through to raw text.
  }
  return { errorCode: '', detail: bodyText };
}

function parseJsonResponse(bodyText, stepName) {
  try {
    return JSON.parse(bodyText);
  } catch (err) {
    throw new UpdatesClientError(
      `${stepName} returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      { responseBody: bodyText, cause: err },
    );
  }
}

function buildRequestSignal(
  timeoutMs,
  callerSignal,
  defaultTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
) {
  const effectiveTimeoutMs = timeoutMs ?? defaultTimeoutMs;
  if (
    typeof effectiveTimeoutMs !== 'number' ||
    !Number.isFinite(effectiveTimeoutMs) ||
    effectiveTimeoutMs <= 0
  ) {
    throw new Error(
      `Invalid timeoutMs "${String(effectiveTimeoutMs)}": expected a positive finite number`,
    );
  }
  const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
  if (callerSignal) {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  return timeoutSignal;
}

async function requestJsonWithRetry(
  stepName,
  requestFn,
  {
    maxAttempts = 5,
    baseDelayMs = 500,
    maxDelayMs = 15_000,
    sleep = defaultSleep,
    nowMs = () => Date.now(),
    warn = (msg) => console.error(msg),
    allow404 = false,
    signal,
  } = {},
) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let response;
    let bodyText = '';
    try {
      response = await requestFn();
      bodyText = await response.text();
    } catch (err) {
      if (signal?.aborted || attempt >= maxAttempts) {
        throw new UpdatesClientError(
          `${stepName} failed after ${attempt} attempt(s): ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
      const delayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs, null, nowMs());
      warn(
        `updates-client: ${stepName} network error on attempt ${attempt}/${maxAttempts} (${err instanceof Error ? err.message : String(err)}); retrying in ${delayMs}ms.`,
      );
      await sleep(delayMs);
      continue;
    }

    if (response.ok) {
      return parseJsonResponse(bodyText, stepName);
    }

    const { errorCode, detail } = parseErrorBody(bodyText);

    if (allow404 && response.status === 404 && errorCode === 'not_found') {
      return null;
    }

    const isNonRetryable503 = response.status === 503 && errorCode === 'certificate_invalid';
    if (RETRYABLE_STATUS_SET.has(response.status) && !isNonRetryable503 && attempt < maxAttempts) {
      const retryAfter = response.headers?.get?.('retry-after') ?? null;
      const delayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs, retryAfter, nowMs());
      warn(
        `updates-client: ${stepName} returned HTTP ${response.status} on attempt ${attempt}/${maxAttempts}; retrying in ${delayMs}ms.`,
      );
      await sleep(delayMs);
      continue;
    }

    const codeSuffix = errorCode ? ` (${errorCode})` : '';
    throw new UpdatesClientError(
      `${stepName} failed with HTTP ${response.status}${codeSuffix}: ${detail || 'empty response'}`,
      {
        status: response.status,
        errorCode,
        responseBody: bodyText,
      },
    );
  }

  throw new UpdatesClientError(`${stepName} exhausted retries unexpectedly`);
}

function validateHeaderValueNoCrLf(value, label) {
  if (/[\r\n]/.test(value)) {
    throw new Error(`${label} must not contain CR or LF characters`);
  }
}

export function buildPublishMultipartPayload({ metadata, manifestBytes, assets }) {
  if (!metadata || typeof metadata !== 'object') {
    throw new Error('metadata object is required');
  }
  const manifestBuf = Buffer.isBuffer(manifestBytes)
    ? manifestBytes
    : Buffer.from(manifestBytes, 'utf8');
  if (manifestBuf.length === 0) {
    throw new Error('manifestBytes must not be empty');
  }
  const metadataBuf = Buffer.from(JSON.stringify(metadata), 'utf8');

  const assetEntries = [];
  if (assets instanceof Map) {
    for (const [sha, item] of assets.entries()) {
      assetEntries.push([sha, item]);
    }
  } else if (Array.isArray(assets)) {
    for (const item of assets) {
      assetEntries.push([item.sha256Hex, item]);
    }
  } else {
    throw new Error('assets must be a Map or Array of StagedUploadAsset');
  }

  assetEntries.sort(([a], [b]) => a.localeCompare(b));
  for (const [sha, item] of assetEntries) {
    if (!isValidSha256Hex(sha)) {
      throw new Error(`Invalid asset sha256Hex "${String(sha)}"`);
    }
    if (!item || !Buffer.isBuffer(item.bytes)) {
      throw new Error(`Asset ${sha} is missing Buffer bytes`);
    }
  }

  let boundary = `outpost-updates-${crypto.randomBytes(16).toString('hex')}`;
  const allBuffers = [metadataBuf, manifestBuf, ...assetEntries.map(([, item]) => item.bytes)];
  while (allBuffers.some((buf) => buf.includes(boundary))) {
    boundary = `outpost-updates-${crypto.randomBytes(16).toString('hex')}`;
  }

  const crlf = Buffer.from('\r\n', 'utf8');
  const chunks = [];
  const pushPart = (headers, payloadBuf) => {
    chunks.push(Buffer.from(`--${boundary}\r\n`, 'utf8'));
    for (const [k, v] of headers) {
      validateHeaderValueNoCrLf(v, k);
      chunks.push(Buffer.from(`${k}: ${v}\r\n`, 'utf8'));
    }
    chunks.push(crlf);
    chunks.push(payloadBuf);
    chunks.push(crlf);
  };

  pushPart(
    [
      ['Content-Disposition', 'form-data; name="metadata"'],
      ['Content-Type', 'application/json'],
    ],
    metadataBuf,
  );

  const manifestHeaders = [
    ['Content-Disposition', 'form-data; name="manifest"'],
    ['Content-Type', 'application/json'],
  ];
  if (typeof metadata.signature === 'string' && metadata.signature.length > 0) {
    manifestHeaders.push(['expo-signature', metadata.signature]);
  }
  pushPart(manifestHeaders, manifestBuf);

  for (const [sha, item] of assetEntries) {
    const contentType =
      typeof item.contentType === 'string' && item.contentType.trim().length > 0
        ? item.contentType.trim()
        : 'application/octet-stream';
    pushPart(
      [
        ['Content-Disposition', `form-data; name="asset:${sha}"`],
        ['Content-Type', contentType],
      ],
      item.bytes,
    );
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));

  return {
    boundary,
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(chunks),
  };
}

export async function publishUpdate({
  baseUrl,
  token,
  signedBundle,
  idempotencyKey,
  allowInsecureHttp = false,
  fetchImpl = globalThis.fetch,
  timeoutMs,
  signal,
  maxAttempts,
  baseDelayMs,
  maxDelayMs,
  sleep,
  nowMs,
  warn,
}) {
  const origin = normalizeServiceOrigin(baseUrl, allowInsecureHttp);
  const bearer = requireToken(token);
  if (!signedBundle || !signedBundle.publishMetadata || !signedBundle.manifestBytes) {
    throw new Error(
      'signedBundle with publishMetadata, manifestBytes, and assetsBySha256 is required',
    );
  }

  const meta = signedBundle.publishMetadata;
  const resolvedIdempKey =
    idempotencyKey ?? `publish-${meta.platform}-${meta.publishSequence}-${meta.updateId}`;
  if (!isValidIdempotencyKey(resolvedIdempKey)) {
    throw new Error(
      `Invalid idempotencyKey "${String(resolvedIdempKey)}": must be 1-128 chars of [A-Za-z0-9._:-]`,
    );
  }

  const multipart = buildPublishMultipartPayload({
    metadata: meta,
    manifestBytes: signedBundle.manifestBytes,
    assets: signedBundle.assetsBySha256,
  });

  return requestJsonWithRetry(
    'POST /api/publish',
    () =>
      fetchImpl(`${origin}/api/publish`, {
        method: 'POST',
        redirect: 'error',
        signal: buildRequestSignal(timeoutMs, signal, DEFAULT_PUBLISH_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${bearer}`,
          'Content-Type': multipart.contentType,
          'Idempotency-Key': resolvedIdempKey,
        },
        body: multipart.body,
      }),
    { maxAttempts, baseDelayMs, maxDelayMs, sleep, nowMs, warn, signal },
  );
}

export async function publishExportedUpdate({
  baseUrl,
  token,
  exportDir,
  platform,
  runtimeVersion,
  gitSha,
  publishSequence,
  privateKeyPem,
  certificatePem,
  keyId = DEFAULT_KEY_ID,
  updateId,
  createdAt,
  expoClient,
  metadata,
  idempotencyKey,
  allowInsecureHttp = false,
  fetchImpl = globalThis.fetch,
  timeoutMs,
  signal,
  maxAttempts,
  baseDelayMs,
  maxDelayMs,
  sleep,
  nowMs,
  warn,
}) {
  const signedBundle = buildSignedOtaBundle({
    exportDir,
    platform,
    runtimeVersion,
    baseUrl,
    gitSha,
    publishSequence,
    privateKeyPem,
    certificatePem,
    keyId,
    updateId,
    createdAt,
    expoClient,
    metadata,
    allowInsecureHttp,
  });

  return publishUpdate({
    baseUrl,
    token,
    signedBundle,
    idempotencyKey,
    allowInsecureHttp,
    fetchImpl,
    timeoutMs,
    signal,
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    sleep,
    nowMs,
    warn,
  });
}

export async function getFingerprints({
  baseUrl,
  token,
  allowInsecureHttp = false,
  fetchImpl = globalThis.fetch,
  timeoutMs,
  signal,
  maxAttempts,
  baseDelayMs,
  maxDelayMs,
  sleep,
  nowMs,
  warn,
}) {
  const origin = normalizeServiceOrigin(baseUrl, allowInsecureHttp);
  const bearer = requireToken(token);
  return requestJsonWithRetry(
    'GET /api/fingerprints',
    () =>
      fetchImpl(`${origin}/api/fingerprints`, {
        method: 'GET',
        redirect: 'error',
        signal: buildRequestSignal(timeoutMs, signal),
        headers: {
          Authorization: `Bearer ${bearer}`,
        },
      }),
    { maxAttempts, baseDelayMs, maxDelayMs, sleep, nowMs, warn, signal },
  );
}

export async function getFingerprint({
  baseUrl,
  token,
  platform,
  allowInsecureHttp = false,
  fetchImpl = globalThis.fetch,
  timeoutMs,
  signal,
  maxAttempts,
  baseDelayMs,
  maxDelayMs,
  sleep,
  nowMs,
  warn,
}) {
  if (!isValidPlatform(platform)) {
    throw new Error(`Invalid platform "${String(platform)}": expected "ios" or "android"`);
  }
  const origin = normalizeServiceOrigin(baseUrl, allowInsecureHttp);
  const bearer = requireToken(token);
  return requestJsonWithRetry(
    `GET /api/fingerprints/${platform}`,
    () =>
      fetchImpl(`${origin}/api/fingerprints/${platform}`, {
        method: 'GET',
        redirect: 'error',
        signal: buildRequestSignal(timeoutMs, signal),
        headers: {
          Authorization: `Bearer ${bearer}`,
        },
      }),
    { maxAttempts, baseDelayMs, maxDelayMs, sleep, nowMs, warn, allow404: true, signal },
  );
}

export async function putFingerprint({
  baseUrl,
  token,
  platform,
  fingerprint,
  buildNumber,
  nativeGitSha,
  uploadedAt,
  nativeSequence,
  idempotencyKey,
  allowInsecureHttp = false,
  fetchImpl = globalThis.fetch,
  timeoutMs,
  signal,
  maxAttempts,
  baseDelayMs,
  maxDelayMs,
  sleep,
  nowMs,
  warn,
}) {
  if (!isValidPlatform(platform)) {
    throw new Error(`Invalid platform "${String(platform)}": expected "ios" or "android"`);
  }
  if (!isValidRuntimeVersion(fingerprint)) {
    throw new Error(`Invalid fingerprint "${String(fingerprint)}"`);
  }
  if (!Number.isSafeInteger(buildNumber) || buildNumber <= 0) {
    throw new Error(`Invalid buildNumber "${String(buildNumber)}": expected positive integer`);
  }
  if (!isValidGitSha(nativeGitSha)) {
    throw new Error(`Invalid nativeGitSha "${String(nativeGitSha)}"`);
  }
  if (!Number.isSafeInteger(nativeSequence) || nativeSequence <= 0) {
    throw new Error(
      `Invalid nativeSequence "${String(nativeSequence)}": expected positive integer`,
    );
  }
  if (uploadedAt !== undefined && !isValidRfc3339Timestamp(uploadedAt)) {
    throw new Error(
      `Invalid uploadedAt "${String(uploadedAt)}": expected strict RFC 3339 timestamp`,
    );
  }

  const origin = normalizeServiceOrigin(baseUrl, allowInsecureHttp);
  const bearer = requireToken(token);
  const resolvedIdempKey =
    idempotencyKey ?? `fingerprint-${platform}-${nativeSequence}-${buildNumber}`;
  if (!isValidIdempotencyKey(resolvedIdempKey)) {
    throw new Error(
      `Invalid idempotencyKey "${String(resolvedIdempKey)}": must be 1-128 chars of [A-Za-z0-9._:-]`,
    );
  }

  const payload = {
    fingerprint,
    buildNumber,
    nativeGitSha,
    ...(uploadedAt !== undefined ? { uploadedAt } : {}),
    nativeSequence,
  };
  const body = JSON.stringify(payload);

  return requestJsonWithRetry(
    `PUT /api/fingerprints/${platform}`,
    () =>
      fetchImpl(`${origin}/api/fingerprints/${platform}`, {
        method: 'PUT',
        redirect: 'error',
        signal: buildRequestSignal(timeoutMs, signal),
        headers: {
          Authorization: `Bearer ${bearer}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': resolvedIdempKey,
        },
        body,
      }),
    { maxAttempts, baseDelayMs, maxDelayMs, sleep, nowMs, warn, signal },
  );
}

export async function getDeliveryStates({
  baseUrl,
  token,
  allowInsecureHttp = false,
  fetchImpl = globalThis.fetch,
  timeoutMs,
  signal,
  maxAttempts,
  baseDelayMs,
  maxDelayMs,
  sleep,
  nowMs,
  warn,
}) {
  const origin = normalizeServiceOrigin(baseUrl, allowInsecureHttp);
  const bearer = requireToken(token);
  return requestJsonWithRetry(
    'GET /api/delivery-state',
    () =>
      fetchImpl(`${origin}/api/delivery-state`, {
        method: 'GET',
        redirect: 'error',
        signal: buildRequestSignal(timeoutMs, signal),
        headers: {
          Authorization: `Bearer ${bearer}`,
        },
      }),
    { maxAttempts, baseDelayMs, maxDelayMs, sleep, nowMs, warn, signal },
  );
}

export async function getDeliveryState({
  baseUrl,
  token,
  platform,
  allowInsecureHttp = false,
  fetchImpl = globalThis.fetch,
  timeoutMs,
  signal,
  maxAttempts,
  baseDelayMs,
  maxDelayMs,
  sleep,
  nowMs,
  warn,
}) {
  if (!isValidPlatform(platform)) {
    throw new Error(`Invalid platform "${String(platform)}": expected "ios" or "android"`);
  }
  const origin = normalizeServiceOrigin(baseUrl, allowInsecureHttp);
  const bearer = requireToken(token);
  return requestJsonWithRetry(
    `GET /api/delivery-state/${platform}`,
    () =>
      fetchImpl(`${origin}/api/delivery-state/${platform}`, {
        method: 'GET',
        redirect: 'error',
        signal: buildRequestSignal(timeoutMs, signal),
        headers: {
          Authorization: `Bearer ${bearer}`,
        },
      }),
    { maxAttempts, baseDelayMs, maxDelayMs, sleep, nowMs, warn, allow404: true, signal },
  );
}

export async function putDeliveryState({
  baseUrl,
  token,
  platform,
  lastDeliveredGitSha,
  lastDeliveredKind,
  deliverySequence,
  runtimeVersion,
  updateId,
  buildNumber,
  updatedAt,
  idempotencyKey,
  allowInsecureHttp = false,
  fetchImpl = globalThis.fetch,
  timeoutMs,
  signal,
  maxAttempts,
  baseDelayMs,
  maxDelayMs,
  sleep,
  nowMs,
  warn,
}) {
  if (!isValidPlatform(platform)) {
    throw new Error(`Invalid platform "${String(platform)}": expected "ios" or "android"`);
  }
  if (!isValidGitSha(lastDeliveredGitSha)) {
    throw new Error(`Invalid lastDeliveredGitSha "${String(lastDeliveredGitSha)}"`);
  }
  if (typeof lastDeliveredKind !== 'string' || !DELIVERY_KINDS.has(lastDeliveredKind)) {
    throw new Error(
      `Invalid lastDeliveredKind "${String(lastDeliveredKind)}": expected "ota" or "native"`,
    );
  }
  if (!Number.isSafeInteger(deliverySequence) || deliverySequence <= 0) {
    throw new Error(
      `Invalid deliverySequence "${String(deliverySequence)}": expected positive integer`,
    );
  }
  if (runtimeVersion !== undefined && !isValidRuntimeVersion(runtimeVersion)) {
    throw new Error(`Invalid runtimeVersion "${String(runtimeVersion)}"`);
  }
  if (updateId !== undefined && !isValidUuid(updateId)) {
    throw new Error(`Invalid updateId "${String(updateId)}"`);
  }
  if (buildNumber !== undefined && (!Number.isSafeInteger(buildNumber) || buildNumber < 0)) {
    throw new Error(`Invalid buildNumber "${String(buildNumber)}": expected non-negative integer`);
  }
  if (updatedAt !== undefined && !isValidRfc3339Timestamp(updatedAt)) {
    throw new Error(`Invalid updatedAt "${String(updatedAt)}": expected strict RFC 3339 timestamp`);
  }

  const origin = normalizeServiceOrigin(baseUrl, allowInsecureHttp);
  const bearer = requireToken(token);
  const resolvedIdempKey =
    idempotencyKey ?? `delivery-${platform}-${deliverySequence}-${lastDeliveredKind}`;
  if (!isValidIdempotencyKey(resolvedIdempKey)) {
    throw new Error(
      `Invalid idempotencyKey "${String(resolvedIdempKey)}": must be 1-128 chars of [A-Za-z0-9._:-]`,
    );
  }

  const payload = {
    lastDeliveredGitSha,
    lastDeliveredKind,
    deliverySequence,
    ...(runtimeVersion !== undefined ? { runtimeVersion } : {}),
    ...(updateId !== undefined ? { updateId } : {}),
    ...(buildNumber !== undefined ? { buildNumber } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
  const body = JSON.stringify(payload);

  return requestJsonWithRetry(
    `PUT /api/delivery-state/${platform}`,
    () =>
      fetchImpl(`${origin}/api/delivery-state/${platform}`, {
        method: 'PUT',
        redirect: 'error',
        signal: buildRequestSignal(timeoutMs, signal),
        headers: {
          Authorization: `Bearer ${bearer}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': resolvedIdempKey,
        },
        body,
      }),
    { maxAttempts, baseDelayMs, maxDelayMs, sleep, nowMs, warn, signal },
  );
}

function usage() {
  return [
    'Usage: node mobile/scripts/updates-client.mjs <command> [options]',
    '',
    'Commands:',
    '  publish             Sign `expo export` output offline and upload to POST /api/publish.',
    '  get-fingerprints    Fetch GET /api/fingerprints (or /api/fingerprints/{platform}).',
    '  put-fingerprint     Update PUT /api/fingerprints/{platform} with Idempotency-Key retry.',
    '  get-delivery-state  Fetch GET /api/delivery-state (or /api/delivery-state/{platform}).',
    '  put-delivery-state  Update PUT /api/delivery-state/{platform} with Idempotency-Key retry.',
    '',
    'Common options:',
    '  --base-url <url>            Updates server origin (or OUTPOST_UPDATES_BASE_URL).',
    '  --token-file <path>         File containing Bearer token (or OUTPOST_UPDATES_PUBLISH_TOKEN).',
    '  --idempotency-key <key>     Optional explicit Idempotency-Key.',
    '  --allow-insecure-http       Allow http:// base URLs (local testing only).',
    '  -h, --help                  Show this help message.',
  ].join('\n');
}

function parsePositiveInt(raw, label) {
  if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw.trim())) {
    throw new Error(`Invalid ${label} "${String(raw)}": expected a positive integer`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid ${label} "${raw}": out of safe integer range`);
  }
  return value;
}

function parseNonNegativeInt(raw, label) {
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]*)$/.test(raw.trim())) {
    throw new Error(`Invalid ${label} "${String(raw)}": expected a non-negative integer`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${label} "${raw}": out of safe integer range`);
  }
  return value;
}

const VALID_COMMANDS = new Set([
  'publish',
  'get-fingerprints',
  'put-fingerprint',
  'get-delivery-state',
  'put-delivery-state',
]);

function parseCliArgs(args) {
  if (args.length === 0 || args[0] === '-h' || args[0] === '--help') {
    return { help: true };
  }
  const command = args[0];
  if (!VALID_COMMANDS.has(command)) {
    throw new Error(`Unknown command "${command}"`);
  }

  const opts = {
    help: false,
    command,
    allowInsecureHttp: false,
  };

  const valueFlags = new Map([
    ['--base-url', 'baseUrl'],
    ['--token-file', 'tokenFile'],
    ['--idempotency-key', 'idempotencyKey'],
    ['--platform', 'platform'],
    ['--export-dir', 'exportDir'],
    ['--runtime-version', 'runtimeVersion'],
    ['--git-sha', 'gitSha'],
    ['--publish-sequence', 'publishSequence'],
    ['--private-key-file', 'privateKeyFile'],
    ['--certificate-file', 'certificateFile'],
    ['--key-id', 'keyId'],
    ['--update-id', 'updateId'],
    ['--created-at', 'createdAt'],
    ['--expo-client-file', 'expoClientFile'],
    ['--fingerprint', 'fingerprint'],
    ['--build-number', 'buildNumber'],
    ['--native-git-sha', 'nativeGitSha'],
    ['--uploaded-at', 'uploadedAt'],
    ['--native-sequence', 'nativeSequence'],
    ['--last-delivered-git-sha', 'lastDeliveredGitSha'],
    ['--last-delivered-kind', 'lastDeliveredKind'],
    ['--delivery-sequence', 'deliverySequence'],
    ['--updated-at', 'updatedAt'],
  ]);

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '--allow-insecure-http') {
      opts.allowInsecureHttp = true;
      continue;
    }
    const eqIndex = arg.indexOf('=');
    const flag = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
    const targetKey = valueFlags.get(flag);
    if (!targetKey) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    if (opts[targetKey] !== undefined) {
      throw new Error(`Duplicate argument: ${flag}`);
    }
    let value;
    if (eqIndex >= 0) {
      value = arg.slice(eqIndex + 1);
    } else {
      if (i + 1 >= args.length) {
        throw new Error(`Missing value for ${flag}`);
      }
      value = args[i + 1];
      i += 1;
    }
    if (value.length === 0) {
      throw new Error(`Empty value for ${flag}`);
    }
    opts[targetKey] = value;
  }

  return opts;
}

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

  try {
    const baseUrl = opts.baseUrl ?? process.env.OUTPOST_UPDATES_BASE_URL;
    const token = opts.tokenFile
      ? fs.readFileSync(opts.tokenFile, 'utf8').trim()
      : process.env.OUTPOST_UPDATES_PUBLISH_TOKEN;

    let result;
    switch (opts.command) {
      case 'publish': {
        const privateKeyPem = opts.privateKeyFile
          ? fs.readFileSync(opts.privateKeyFile, 'utf8')
          : process.env.OUTPOST_OTA_SIGNING_PRIVATE_KEY_PEM;
        if (!privateKeyPem) {
          throw new Error(
            'Missing RSA private key: provide --private-key-file or OUTPOST_OTA_SIGNING_PRIVATE_KEY_PEM',
          );
        }
        const certificatePem = opts.certificateFile
          ? fs.readFileSync(opts.certificateFile, 'utf8')
          : undefined;
        const expoClient = opts.expoClientFile
          ? JSON.parse(fs.readFileSync(opts.expoClientFile, 'utf8'))
          : undefined;
        result = await publishExportedUpdate({
          baseUrl,
          token,
          exportDir: opts.exportDir,
          platform: opts.platform,
          runtimeVersion: opts.runtimeVersion,
          gitSha: opts.gitSha,
          publishSequence: parsePositiveInt(opts.publishSequence, '--publish-sequence'),
          privateKeyPem,
          certificatePem,
          keyId: opts.keyId ?? DEFAULT_KEY_ID,
          updateId: opts.updateId,
          createdAt: opts.createdAt,
          expoClient,
          idempotencyKey: opts.idempotencyKey,
          allowInsecureHttp: opts.allowInsecureHttp,
        });
        break;
      }

      case 'get-fingerprints':
        result = opts.platform
          ? await getFingerprint({
              baseUrl,
              token,
              platform: opts.platform,
              allowInsecureHttp: opts.allowInsecureHttp,
            })
          : await getFingerprints({
              baseUrl,
              token,
              allowInsecureHttp: opts.allowInsecureHttp,
            });
        break;

      case 'put-fingerprint':
        result = await putFingerprint({
          baseUrl,
          token,
          platform: opts.platform,
          fingerprint: opts.fingerprint,
          buildNumber: parsePositiveInt(opts.buildNumber, '--build-number'),
          nativeGitSha: opts.nativeGitSha,
          uploadedAt: opts.uploadedAt,
          nativeSequence: parsePositiveInt(opts.nativeSequence, '--native-sequence'),
          idempotencyKey: opts.idempotencyKey,
          allowInsecureHttp: opts.allowInsecureHttp,
        });
        break;

      case 'get-delivery-state':
        result = opts.platform
          ? await getDeliveryState({
              baseUrl,
              token,
              platform: opts.platform,
              allowInsecureHttp: opts.allowInsecureHttp,
            })
          : await getDeliveryStates({
              baseUrl,
              token,
              allowInsecureHttp: opts.allowInsecureHttp,
            });
        break;

      case 'put-delivery-state':
        result = await putDeliveryState({
          baseUrl,
          token,
          platform: opts.platform,
          lastDeliveredGitSha: opts.lastDeliveredGitSha,
          lastDeliveredKind: opts.lastDeliveredKind,
          deliverySequence: parsePositiveInt(opts.deliverySequence, '--delivery-sequence'),
          runtimeVersion: opts.runtimeVersion,
          updateId: opts.updateId,
          buildNumber:
            opts.buildNumber !== undefined
              ? parseNonNegativeInt(opts.buildNumber, '--build-number')
              : undefined,
          updatedAt: opts.updatedAt,
          idempotencyKey: opts.idempotencyKey,
          allowInsecureHttp: opts.allowInsecureHttp,
        });
        break;

      default:
        throw new Error(`Unsupported command "${opts.command}"`);
    }

    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) {
    return false;
  }
  const resolved = path.resolve(process.argv[1]);
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(resolved)).href;
  } catch {
    return metaUrl === pathToFileURL(resolved).href;
  }
}

if (isMainModule(import.meta.url)) {
  void main();
}
