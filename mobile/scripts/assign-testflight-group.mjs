#!/usr/bin/env node
/**
 * App Store Connect API TestFlight Internal Beta Group assignment helper.
 *
 * Uses Node built-ins only (ES256 JWT via `node:crypto`). Matches the exact
 * `(app, platform, marketingVersion, buildNumber)` build, waits through
 * processing and export-compliance states, verifies the target group is an
 * Internal Beta Group (`isInternalGroup === true`), assigns idempotently,
 * and verifies resulting membership.
 */
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';

export const VALID_ASC_PLATFORMS = Object.freeze(['IOS', 'MAC_OS', 'TV_OS', 'VISION_OS']);
export const DEFAULT_ASC_API_BASE_URL = 'https://api.appstoreconnect.apple.com';
export const DEFAULT_ASC_JWT_LIFETIME_SEC = 900;
export const RETRYABLE_HTTP_STATUSES = Object.freeze([408, 429, 500, 502, 503, 504]);

const MAX_ASC_JWT_LIFETIME_SEC = 1200;
const JWT_REFRESH_BUFFER_SEC = 60;
const RETRYABLE_STATUS_SET = new Set(RETRYABLE_HTTP_STATUSES);
const MAX_PAGINATION_PAGES = 50;
const POSITIVE_INT_PATTERN = /^[1-9][0-9]*$/;

const TERMINAL_PROCESSING_STATES = new Set(['INVALID', 'FAILED']);
const TERMINAL_INTERNAL_BETA_STATES = new Set([
  'PROCESSING_EXCEPTION',
  'EXPIRED',
  'INVALID',
  'FAILED',
]);
const WAITING_INTERNAL_BETA_STATES = new Set([
  'PROCESSING',
  'MISSING_EXPORT_COMPLIANCE',
  'IN_EXPORT_COMPLIANCE_REVIEW',
]);
const READY_INTERNAL_BETA_STATES = new Set([
  'READY_FOR_BETA_TESTING',
  'IN_BETA_TESTING',
]);

function requireNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${name} must be a non-empty string.`);
  }
  return value.trim();
}

function validateApiBaseUrl(rawUrl) {
  const trimmed = requireNonEmptyString(rawUrl, 'apiBaseUrl').replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid apiBaseUrl "${rawUrl}".`);
  }
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]');
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error(`apiBaseUrl must use HTTPS (or local loopback HTTP for tests), got "${rawUrl}".`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`apiBaseUrl must not embed credentials, got "${rawUrl}".`);
  }
  return trimmed;
}

export function createAppStoreConnectJwt({
  keyPem,
  keyId,
  issuerId,
  nowSec = Math.floor(Date.now() / 1000),
  lifetimeSec = DEFAULT_ASC_JWT_LIFETIME_SEC,
}) {
  const pem = requireNonEmptyString(keyPem, 'keyPem');
  const kid = requireNonEmptyString(keyId, 'keyId');
  const iss = requireNonEmptyString(issuerId, 'issuerId');
  if (!Number.isInteger(nowSec) || nowSec < 0) {
    throw new Error(`Invalid nowSec: ${String(nowSec)}.`);
  }
  if (
    !Number.isInteger(lifetimeSec) ||
    lifetimeSec <= 0 ||
    lifetimeSec > MAX_ASC_JWT_LIFETIME_SEC
  ) {
    throw new Error(
      `Invalid lifetimeSec ${String(lifetimeSec)}: must be an integer in 1..${MAX_ASC_JWT_LIFETIME_SEC}.`,
    );
  }

  const b64url = (input) => Buffer.from(input, 'utf8').toString('base64url');
  const header = b64url(JSON.stringify({ alg: 'ES256', kid, typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      iss,
      iat: nowSec,
      exp: nowSec + lifetimeSec,
      aud: 'appstoreconnect-v1',
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: pem,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${signature.toString('base64url')}`;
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

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

async function defaultSleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultNodeFetch(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.request(
      parsed,
      { method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          const textBody = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          const headerMap = new Map();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              headerMap.set(k.toLowerCase(), v.join(', '));
            } else if (v !== undefined) {
              headerMap.set(k.toLowerCase(), String(v));
            }
          }
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: {
              get(name) {
                return headerMap.get(String(name).toLowerCase()) ?? null;
              },
            },
            async text() {
              return textBody;
            },
          });
        });
        res.on('error', reject);
      },
    );
    req.setTimeout(DEFAULT_REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error(`Request timed out after ${DEFAULT_REQUEST_TIMEOUT_MS}ms`));
    });
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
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

function formatAscErrorDetail(bodyText) {
  if (!bodyText) {
    return '';
  }
  try {
    const parsed = JSON.parse(bodyText);
    if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
      return parsed.errors
        .map((e) => [e.code, e.title, e.detail].filter(Boolean).join(': '))
        .join('; ');
    }
  } catch {
    // Fall back to truncated raw text.
  }
  return bodyText.slice(0, 400);
}

function createAscClient({
  keyPem,
  keyId,
  issuerId,
  apiBaseUrl,
  fetchImpl,
  sleep,
  nowMs,
  maxAttempts,
  baseDelayMs,
  maxDelayMs,
  warn,
}) {
  let cachedToken = null;
  let cachedTokenExpSec = 0;

  function getAuthHeader() {
    const nowSec = Math.floor(nowMs() / 1000);
    if (!cachedToken || nowSec >= cachedTokenExpSec - JWT_REFRESH_BUFFER_SEC) {
      cachedToken = createAppStoreConnectJwt({
        keyPem,
        keyId,
        issuerId,
        nowSec,
        lifetimeSec: DEFAULT_ASC_JWT_LIFETIME_SEC,
      });
      cachedTokenExpSec = nowSec + DEFAULT_ASC_JWT_LIFETIME_SEC;
    }
    return `Bearer ${cachedToken}`;
  }

  function resolveUrl(urlOrPath) {
    if (urlOrPath.startsWith('http://') || urlOrPath.startsWith('https://')) {
      const target = new URL(urlOrPath);
      const base = new URL(apiBaseUrl);
      if (target.origin !== base.origin) {
        throw new Error(
          `Refusing cross-origin pagination/API URL "${urlOrPath}" (expected origin "${base.origin}").`,
        );
      }
      return urlOrPath;
    }
    return `${apiBaseUrl}${urlOrPath.startsWith('/') ? '' : '/'}${urlOrPath}`;
  }

  async function request(stepName, urlOrPath, { method = 'GET', body } = {}) {
    const url = resolveUrl(urlOrPath);
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const headers = {
        Authorization: getAuthHeader(),
        Accept: 'application/json',
      };
      let serializedBody;
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        serializedBody = JSON.stringify(body);
      }

      let response;
      let bodyText = '';
      try {
        response = await fetchImpl(url, {
          method,
          headers,
          ...(serializedBody !== undefined ? { body: serializedBody } : {}),
        });
        bodyText = await response.text();
      } catch (err) {
        if (attempt >= maxAttempts) {
          throw new Error(
            `${stepName} failed after ${attempt} attempt(s): ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          );
        }
        const delayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs, null, nowMs());
        warn(
          `assign-testflight-group: ${stepName} network error on attempt ${attempt}/${maxAttempts} (${err instanceof Error ? err.message : String(err)}); retrying in ${delayMs}ms.`,
        );
        await sleep(delayMs);
        continue;
      }

      if (response.ok) {
        return { response, bodyText };
      }

      if (RETRYABLE_STATUS_SET.has(response.status) && attempt < maxAttempts) {
        const retryAfter = response.headers?.get?.('retry-after') ?? null;
        const delayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs, retryAfter, nowMs());
        warn(
          `assign-testflight-group: ${stepName} returned HTTP ${response.status} on attempt ${attempt}/${maxAttempts}; retrying in ${delayMs}ms.`,
        );
        await sleep(delayMs);
        continue;
      }

      return { response, bodyText };
    }

    throw new Error(`${stepName} failed unexpectedly without returning a response.`);
  }

  async function getPaginated(stepName, initialPath) {
    const items = [];
    const included = [];
    let nextUrl = initialPath;

    for (let page = 1; page <= MAX_PAGINATION_PAGES && nextUrl; page += 1) {
      const { response, bodyText } = await request(stepName, nextUrl, { method: 'GET' });
      if (!response.ok) {
        throw new Error(
          `${stepName} failed (HTTP ${response.status}): ${formatAscErrorDetail(bodyText)}`,
        );
      }
      const parsed = parseJsonBody(bodyText, stepName);
      if (Array.isArray(parsed?.data)) {
        items.push(...parsed.data);
      }
      if (Array.isArray(parsed?.included)) {
        included.push(...parsed.included);
      }
      const nextLink = typeof parsed?.links?.next === 'string' ? parsed.links.next.trim() : '';
      nextUrl = nextLink || null;
      if (nextUrl && page === MAX_PAGINATION_PAGES) {
        throw new Error(`${stepName} exceeded pagination safety limit (${MAX_PAGINATION_PAGES} pages).`);
      }
    }

    return { data: items, included };
  }

  return { request, getPaginated };
}

function indexIncluded(included) {
  const map = new Map();
  for (const item of included) {
    if (item && typeof item.type === 'string' && typeof item.id === 'string') {
      map.set(`${item.type}:${item.id}`, item);
    }
  }
  return map;
}

function findExactMatchingBuilds({ builds, included, marketingVersion, buildNumber, platform }) {
  const includedMap = indexIncluded(included);
  const matches = [];

  for (const build of builds) {
    if (!build || build.type !== 'builds' || typeof build.id !== 'string') {
      continue;
    }
    if (String(build.attributes?.version ?? '') !== buildNumber) {
      continue;
    }

    const prvRef = build.relationships?.preReleaseVersion?.data;
    if (!prvRef || typeof prvRef.id !== 'string') {
      continue;
    }
    const prv = includedMap.get(`${prvRef.type || 'preReleaseVersions'}:${prvRef.id}`);
    if (!prv) {
      continue;
    }
    if (String(prv.attributes?.version ?? '') !== marketingVersion) {
      continue;
    }
    if (String(prv.attributes?.platform ?? '') !== platform) {
      continue;
    }

    const bbdRef = build.relationships?.buildBetaDetail?.data;
    const buildBetaDetail =
      bbdRef && typeof bbdRef.id === 'string'
        ? includedMap.get(`${bbdRef.type || 'buildBetaDetails'}:${bbdRef.id}`) ?? null
        : null;

    matches.push({ build, preReleaseVersion: prv, buildBetaDetail });
  }

  return matches;
}

async function isBuildAssignedToGroup(client, groupId, buildId) {
  const { data } = await client.getPaginated(
    `read TestFlight group "${groupId}" build memberships`,
    `/v1/betaGroups/${encodeURIComponent(groupId)}/relationships/builds?limit=200`,
  );
  return data.some((item) => item && item.type === 'builds' && item.id === buildId);
}

export async function assignBuildToTestFlightGroup({
  keyPath,
  keyPem,
  keyId,
  issuerId,
  bundleId,
  platform = 'IOS',
  marketingVersion,
  buildNumber,
  groupName,
  apiBaseUrl = DEFAULT_ASC_API_BASE_URL,
  pollIntervalMs = 15_000,
  maxWaitMs = 1_800_000,
  maxAttempts = 6,
  baseDelayMs = 2_000,
  maxDelayMs = 60_000,
  resolveExportCompliance = false,
  verifyAttempts = 5,
  fetchImpl = defaultNodeFetch,
  sleep = defaultSleep,
  nowMs = () => Date.now(),
  log = (msg) => console.log(msg),
  warn = (msg) => console.error(msg),
}) {
  const resolvedBundleId = requireNonEmptyString(bundleId, 'bundleId');
  const resolvedMarketingVersion = requireNonEmptyString(marketingVersion, 'marketingVersion');
  const resolvedBuildNumber = requireNonEmptyString(String(buildNumber ?? ''), 'buildNumber');
  if (!POSITIVE_INT_PATTERN.test(resolvedBuildNumber)) {
    throw new Error(
      `Invalid buildNumber "${resolvedBuildNumber}": expected a positive integer matching ^[1-9][0-9]*$.`,
    );
  }
  const resolvedGroupName = requireNonEmptyString(groupName, 'groupName');
  const resolvedKeyId = requireNonEmptyString(keyId, 'keyId');
  const resolvedIssuerId = requireNonEmptyString(issuerId, 'issuerId');
  const resolvedBaseUrl = validateApiBaseUrl(apiBaseUrl);

  if (!VALID_ASC_PLATFORMS.includes(platform)) {
    throw new Error(
      `Invalid platform "${String(platform)}": expected one of ${VALID_ASC_PLATFORMS.join(', ')}.`,
    );
  }
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 0) {
    throw new Error(`Invalid pollIntervalMs: ${String(pollIntervalMs)}.`);
  }
  if (!Number.isFinite(maxWaitMs) || maxWaitMs < 0) {
    throw new Error(`Invalid maxWaitMs: ${String(maxWaitMs)}.`);
  }

  let resolvedKeyPem = keyPem;
  if (!resolvedKeyPem) {
    const resolvedKeyPath = requireNonEmptyString(keyPath, 'keyPath');
    resolvedKeyPem = fs.readFileSync(resolvedKeyPath, 'utf8');
  }

  const client = createAscClient({
    keyPem: resolvedKeyPem,
    keyId: resolvedKeyId,
    issuerId: resolvedIssuerId,
    apiBaseUrl: resolvedBaseUrl,
    fetchImpl,
    sleep,
    nowMs,
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    warn,
  });

  // 1. Resolve exact app by bundleId.
  const appsResult = await client.getPaginated(
    `lookup App Store Connect app "${resolvedBundleId}"`,
    `/v1/apps?filter[bundleId]=${encodeURIComponent(resolvedBundleId)}&limit=200`,
  );
  const matchingApps = appsResult.data.filter(
    (app) => app && app.type === 'apps' && app.attributes?.bundleId === resolvedBundleId,
  );
  if (matchingApps.length === 0) {
    throw new Error(`App Store Connect app not found for bundleId "${resolvedBundleId}".`);
  }
  if (matchingApps.length > 1) {
    throw new Error(
      `Ambiguous App Store Connect app lookup for bundleId "${resolvedBundleId}": matched ${matchingApps.length} apps.`,
    );
  }
  const appId = matchingApps[0].id;

  // 2. Resolve exact beta group and enforce Internal Beta Group strictly.
  const groupsResult = await client.getPaginated(
    `lookup TestFlight beta group "${resolvedGroupName}"`,
    `/v1/betaGroups?filter[app]=${encodeURIComponent(appId)}&filter[name]=${encodeURIComponent(resolvedGroupName)}&limit=200`,
  );
  const matchingGroups = groupsResult.data.filter(
    (group) => group && group.type === 'betaGroups' && group.attributes?.name === resolvedGroupName,
  );
  if (matchingGroups.length === 0) {
    throw new Error(
      `TestFlight beta group "${resolvedGroupName}" not found for app "${resolvedBundleId}" (appId=${appId}).`,
    );
  }
  if (matchingGroups.length > 1) {
    throw new Error(
      `Ambiguous TestFlight beta group "${resolvedGroupName}" for app "${resolvedBundleId}": matched ${matchingGroups.length} groups.`,
    );
  }
  const targetGroup = matchingGroups[0];
  if (targetGroup.attributes?.isInternalGroup !== true) {
    throw new Error(
      `Refusing to assign build to TestFlight group "${resolvedGroupName}" (id=${targetGroup.id}): ` +
        `group is not an Internal Beta Group (isInternalGroup=${String(targetGroup.attributes?.isInternalGroup)}).`,
    );
  }
  const groupId = targetGroup.id;

  // 3. Poll until the exact (app, platform, marketingVersion, buildNumber) build
  //    exists, completes processing, and satisfies export compliance.
  const startTimeMs = nowMs();
  let matchedBuild = null;
  let patchedExportCompliance = false;
  let lastStatusDescription = 'not yet visible in App Store Connect';

  while (true) {
    const buildsQuery =
      `/v1/builds?filter[app]=${encodeURIComponent(appId)}` +
      `&filter[version]=${encodeURIComponent(resolvedBuildNumber)}` +
      `&filter[preReleaseVersion.version]=${encodeURIComponent(resolvedMarketingVersion)}` +
      `&filter[preReleaseVersion.platform]=${encodeURIComponent(platform)}` +
      '&include=preReleaseVersion,buildBetaDetail&limit=200';
    const buildsResult = await client.getPaginated(
      `query build ${resolvedMarketingVersion} (${resolvedBuildNumber})`,
      buildsQuery,
    );
    const matches = findExactMatchingBuilds({
      builds: buildsResult.data,
      included: buildsResult.included,
      marketingVersion: resolvedMarketingVersion,
      buildNumber: resolvedBuildNumber,
      platform,
    });

    if (matches.length > 1) {
      throw new Error(
        `Ambiguous App Store Connect build lookup for ${resolvedBundleId} ${platform} ` +
          `${resolvedMarketingVersion} (${resolvedBuildNumber}): matched ${matches.length} builds.`,
      );
    }

    if (matches.length === 1) {
      const { build, buildBetaDetail } = matches[0];
      const processingState = String(build.attributes?.processingState ?? '');
      const usesNonExemptEncryption = build.attributes?.usesNonExemptEncryption;
      const internalBuildState = buildBetaDetail?.attributes?.internalBuildState
        ? String(buildBetaDetail.attributes.internalBuildState)
        : null;

      if (TERMINAL_PROCESSING_STATES.has(processingState)) {
        throw new Error(
          `App Store Connect build ${build.id} (${resolvedMarketingVersion} (${resolvedBuildNumber})) ` +
            `entered terminal processingState "${processingState}".`,
        );
      }

      if (internalBuildState && TERMINAL_INTERNAL_BETA_STATES.has(internalBuildState)) {
        throw new Error(
          `App Store Connect build ${build.id} (${resolvedMarketingVersion} (${resolvedBuildNumber})) ` +
            `entered terminal internalBuildState "${internalBuildState}".`,
        );
      }

      if (processingState === 'VALID') {
        const missingExportCompliance =
          internalBuildState === 'MISSING_EXPORT_COMPLIANCE' ||
          usesNonExemptEncryption === null;

        if (internalBuildState === 'MISSING_EXPORT_COMPLIANCE' && usesNonExemptEncryption === true) {
          throw new Error(
            `App Store Connect build ${build.id} (${resolvedMarketingVersion} (${resolvedBuildNumber})) ` +
              `is blocked in MISSING_EXPORT_COMPLIANCE with usesNonExemptEncryption=true; ` +
              `verify ITSAppUsesNonExemptEncryption=false in Info.plist or complete export compliance in App Store Connect.`,
          );
        }

        if (
          missingExportCompliance &&
          (usesNonExemptEncryption === null || usesNonExemptEncryption === undefined)
        ) {
          if (!resolveExportCompliance) {
            throw new Error(
              `App Store Connect build ${build.id} (${resolvedMarketingVersion} (${resolvedBuildNumber})) ` +
                `is missing export compliance (internalBuildState=${internalBuildState ?? 'unset'}, usesNonExemptEncryption=${String(usesNonExemptEncryption)}). ` +
                `Ensure ITSAppUsesNonExemptEncryption=false is set in Info.plist, or opt in with --resolve-export-compliance.`,
            );
          }
          if (!patchedExportCompliance) {
            const patchResult = await client.request(
              `set usesNonExemptEncryption=false on build ${build.id}`,
              `/v1/builds/${encodeURIComponent(build.id)}`,
              {
                method: 'PATCH',
                body: {
                  data: {
                    type: 'builds',
                    id: build.id,
                    attributes: { usesNonExemptEncryption: false },
                  },
                },
              },
            );
            if (!patchResult.response.ok) {
              throw new Error(
                `Failed to set usesNonExemptEncryption=false on build ${build.id} ` +
                  `(HTTP ${patchResult.response.status}): ${formatAscErrorDetail(patchResult.bodyText)}`,
              );
            }
            patchedExportCompliance = true;
            lastStatusDescription = `patched usesNonExemptEncryption=false (internalBuildState=${internalBuildState ?? 'unset'})`;
          } else {
            lastStatusDescription = `processingState=${processingState}, internalBuildState=${internalBuildState ?? 'unset'}, usesNonExemptEncryption=${String(usesNonExemptEncryption)}`;
          }
        } else {
          const betaStateReady =
            internalBuildState === null
              ? usesNonExemptEncryption !== null
              : READY_INTERNAL_BETA_STATES.has(internalBuildState);

          if (betaStateReady) {
            matchedBuild = build;
            break;
          }

          if (internalBuildState && !WAITING_INTERNAL_BETA_STATES.has(internalBuildState)) {
            throw new Error(
              `App Store Connect build ${build.id} (${resolvedMarketingVersion} (${resolvedBuildNumber})) ` +
                `is in unexpected internalBuildState "${internalBuildState}".`,
            );
          }
          lastStatusDescription = `processingState=${processingState}, internalBuildState=${internalBuildState ?? 'unset'}, usesNonExemptEncryption=${String(usesNonExemptEncryption)}`;
        }
      } else {
        lastStatusDescription = `processingState=${processingState || 'unknown'}`;
      }
    } else {
      lastStatusDescription = 'build not yet visible in App Store Connect';
    }

    const elapsedMs = nowMs() - startTimeMs;
    if (elapsedMs >= maxWaitMs) {
      throw new Error(
        `Timed out after ${elapsedMs}ms waiting for build ${resolvedBundleId} ${platform} ` +
          `${resolvedMarketingVersion} (${resolvedBuildNumber}) to become ready for TestFlight Internal ` +
          `(last state: ${lastStatusDescription}).`,
      );
    }

    log(
      `assign-testflight-group: waiting for ${resolvedBundleId} ${resolvedMarketingVersion} (${resolvedBuildNumber}) ` +
        `(${lastStatusDescription}); polling again in ${pollIntervalMs}ms.`,
    );
    await sleep(pollIntervalMs);
  }

  const buildId = matchedBuild.id;

  // 4. Idempotent assignment: check if already assigned before POSTing.
  let alreadyAssigned = await isBuildAssignedToGroup(client, groupId, buildId);
  if (!alreadyAssigned) {
    const assignResult = await client.request(
      `assign build ${buildId} to TestFlight group "${resolvedGroupName}"`,
      `/v1/betaGroups/${encodeURIComponent(groupId)}/relationships/builds`,
      {
        method: 'POST',
        body: {
          data: [{ type: 'builds', id: buildId }],
        },
      },
    );

    if (!assignResult.response.ok) {
      if (assignResult.response.status === 409) {
        const presentAfterConflict = await isBuildAssignedToGroup(client, groupId, buildId);
        if (presentAfterConflict) {
          alreadyAssigned = true;
        } else {
          throw new Error(
            `Failed to assign build ${buildId} to TestFlight group "${resolvedGroupName}" ` +
              `(HTTP 409): ${formatAscErrorDetail(assignResult.bodyText)}`,
          );
        }
      } else {
        throw new Error(
          `Failed to assign build ${buildId} to TestFlight group "${resolvedGroupName}" ` +
            `(HTTP ${assignResult.response.status}): ${formatAscErrorDetail(assignResult.bodyText)}`,
        );
      }
    }
  }

  // 5. Verify resulting membership in the target Internal Beta Group.
  let verified = alreadyAssigned;
  if (!verified) {
    const maxVerifyAttempts = Math.max(1, verifyAttempts);
    for (let attempt = 1; attempt <= maxVerifyAttempts; attempt += 1) {
      if (await isBuildAssignedToGroup(client, groupId, buildId)) {
        verified = true;
        break;
      }
      if (attempt < maxVerifyAttempts) {
        await sleep(Math.min(pollIntervalMs, baseDelayMs));
      }
    }
  }

  if (!verified) {
    throw new Error(
      `Build ${buildId} (${resolvedMarketingVersion} (${resolvedBuildNumber})) was not found in ` +
        `TestFlight group "${resolvedGroupName}" (id=${groupId}) after assignment.`,
    );
  }

  log(
    `assign-testflight-group: ${alreadyAssigned ? 'confirmed existing membership of' : 'assigned and verified'} ` +
      `${resolvedBundleId} ${resolvedMarketingVersion} (${resolvedBuildNumber}, buildId=${buildId}) ` +
      `in TestFlight Internal group "${resolvedGroupName}" (groupId=${groupId}).`,
  );

  return {
    appId,
    bundleId: resolvedBundleId,
    platform,
    marketingVersion: resolvedMarketingVersion,
    buildNumber: resolvedBuildNumber,
    buildId,
    groupId,
    groupName: resolvedGroupName,
    alreadyAssigned,
    verified: true,
    patchedExportCompliance,
  };
}

function usage() {
  return [
    'Usage: node mobile/scripts/assign-testflight-group.mjs [options]',
    '',
    'Options:',
    '  --key-path <path>                Path to App Store Connect API .p8 key (or APP_STORE_CONNECT_API_KEY_PATH)',
    '  --key-id <id>                    App Store Connect API Key ID (or APP_STORE_CONNECT_API_KEY_ID)',
    '  --issuer-id <id>                 App Store Connect API Issuer ID (or APP_STORE_CONNECT_API_ISSUER_ID)',
    '  --bundle-id <id>                 App bundle identifier (e.g. com.tumbleweedlabs.outpost)',
    '  --platform <IOS|MAC_OS|...>      App Store Connect platform (default: IOS)',
    '  --marketing-version <ver>        CFBundleShortVersionString (e.g. 0.1.0)',
    '  --build-number <num>             CFBundleVersion (e.g. 40000100)',
    '  --group-name <name>              Target TestFlight Internal Beta Group name (e.g. "Dogfood" or "Release Candidates")',
    '  --poll-interval-ms <ms>          Poll interval while waiting for build processing (default: 15000)',
    '  --max-wait-ms <ms>               Maximum wait time for build processing & export compliance (default: 1800000)',
    '  --api-base-url <url>             Override App Store Connect API base URL (default: https://api.appstoreconnect.apple.com)',
    '  --resolve-export-compliance      Opt in to PATCH usesNonExemptEncryption=false on MISSING_EXPORT_COMPLIANCE (default: off)',
    '  -h, --help                       Show this help message',
  ].join('\n');
}

function requireArgValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--') || value.trim() === '') {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function parseNonNegativeInt(raw, flag) {
  if (!/^\d+$/.test(String(raw).trim())) {
    throw new Error(`Invalid ${flag} "${String(raw)}": expected a non-negative integer.`);
  }
  return Number(String(raw).trim());
}

function parseCliArgs(argv) {
  const opts = {
    platform: 'IOS',
    resolveExportCompliance: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--key-path':
        opts.keyPath = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--key-id':
        opts.keyId = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--issuer-id':
        opts.issuerId = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--bundle-id':
        opts.bundleId = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--platform':
        opts.platform = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--marketing-version':
        opts.marketingVersion = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--build-number': {
        const rawBuildNumber = requireArgValue(argv, i, arg).trim();
        if (!POSITIVE_INT_PATTERN.test(rawBuildNumber)) {
          throw new Error(
            `Invalid --build-number "${rawBuildNumber}": expected a positive integer matching ^[1-9][0-9]*$.`,
          );
        }
        opts.buildNumber = rawBuildNumber;
        i += 1;
        break;
      }
      case '--group-name':
        opts.groupName = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--poll-interval-ms':
        opts.pollIntervalMs = parseNonNegativeInt(requireArgValue(argv, i, arg), arg);
        i += 1;
        break;
      case '--max-wait-ms':
        opts.maxWaitMs = parseNonNegativeInt(requireArgValue(argv, i, arg), arg);
        i += 1;
        break;
      case '--api-base-url':
        opts.apiBaseUrl = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--resolve-export-compliance':
        opts.resolveExportCompliance = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

const isMainModule =
  process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage());
    process.exit(2);
  }

  if (opts.help) {
    console.log(usage());
    return;
  }

  try {
    await assignBuildToTestFlightGroup({
      keyPath: opts.keyPath ?? process.env.APP_STORE_CONNECT_API_KEY_PATH,
      keyId: opts.keyId ?? process.env.APP_STORE_CONNECT_API_KEY_ID,
      issuerId: opts.issuerId ?? process.env.APP_STORE_CONNECT_API_ISSUER_ID,
      bundleId: opts.bundleId,
      platform: opts.platform,
      marketingVersion: opts.marketingVersion,
      buildNumber: opts.buildNumber,
      groupName: opts.groupName,
      pollIntervalMs: opts.pollIntervalMs,
      maxWaitMs: opts.maxWaitMs,
      apiBaseUrl: opts.apiBaseUrl,
      resolveExportCompliance: opts.resolveExportCompliance,
    });
  } catch (error) {
    console.error(
      `assign-testflight-group failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

if (isMainModule) {
  main().catch((error) => {
    console.error(
      `assign-testflight-group failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
