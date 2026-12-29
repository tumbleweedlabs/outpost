#!/usr/bin/env node
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { URL, pathToFileURL } from 'node:url';

export const DEFAULT_KEY_ID = 'main';
export const SIGNATURE_ALGORITHM = 'rsa-v1_5-sha256';
export const EXPO_PROTOCOL_VERSION = '1';
export const EXPO_SFV_VERSION = '0';

const PLATFORMS = new Set(['ios', 'android']);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const GIT_SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const BASE64_STRICT_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SAFE_FILE_EXTENSION_RE = /^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*$/;
const RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const CODE_SIGNING_EKU_OID = '1.3.6.1.5.5.7.3.3';
const KEY_USAGE_OID_BYTES = Buffer.from([0x55, 0x1d, 0x0f]); // 2.5.29.15

const EXTENSION_CONTENT_TYPES = Object.freeze({
  js: 'application/javascript',
  mjs: 'application/javascript',
  cjs: 'application/javascript',
  hbc: 'application/javascript',
  bundle: 'application/javascript',
  json: 'application/json',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  txt: 'text/plain',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  avif: 'image/avif',
  ttf: 'font/ttf',
  otf: 'font/otf',
  woff: 'font/woff',
  woff2: 'font/woff2',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  mp4: 'video/mp4',
  webm: 'video/webm',
  pdf: 'application/pdf',
  wasm: 'application/wasm',
});

export function isValidPlatform(value) {
  return typeof value === 'string' && PLATFORMS.has(value);
}

export function isValidSha256Hex(value) {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

export function isValidGitSha(value) {
  return typeof value === 'string' && GIT_SHA_RE.test(value);
}

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function isValidIdempotencyKey(value) {
  return typeof value === 'string' && IDEMPOTENCY_KEY_RE.test(value);
}

export function isValidRfc3339Timestamp(value) {
  if (typeof value !== 'string') {
    return false;
  }
  const match = RFC3339_RE.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  if (match[8] !== undefined) {
    const offsetHour = Number(match[9]);
    const offsetMinute = Number(match[10]);
    if (offsetHour > 23 || offsetMinute > 59) {
      return false;
    }
  }
  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

export function deriveDeterministicUpdateId({ platform, runtimeVersion, gitSha, publishSequence }) {
  if (!isValidPlatform(platform)) {
    throw new Error(`Invalid platform "${String(platform)}": expected "ios" or "android"`);
  }
  if (!isValidRuntimeVersion(runtimeVersion)) {
    throw new Error(`Invalid runtimeVersion "${String(runtimeVersion)}"`);
  }
  if (!isValidGitSha(gitSha)) {
    throw new Error(`Invalid gitSha "${String(gitSha)}": expected 40- or 64-char lowercase hex`);
  }
  if (!Number.isSafeInteger(publishSequence) || publishSequence <= 0) {
    throw new Error(
      `Invalid publishSequence "${String(publishSequence)}": expected positive integer`,
    );
  }
  const digest = crypto
    .createHash('sha256')
    .update(
      `outpost-ota-update-id:v1\0${platform}\0${runtimeVersion}\0${gitSha}\0${publishSequence}`,
      'utf8',
    )
    .digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // RFC 4122 / 9562 version 5 layout
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant 1
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function isValidRuntimeVersion(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    return false;
  }
  if (value.includes('..')) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e || code === 0x2f || code === 0x5c) {
      return false;
    }
  }
  return true;
}

export function inferAssetContentType(ext) {
  if (typeof ext !== 'string') {
    return 'application/octet-stream';
  }
  const normalized = ext.trim().replace(/^\.+/, '').toLowerCase();
  if (!normalized) {
    return 'application/octet-stream';
  }
  return Object.prototype.hasOwnProperty.call(EXTENSION_CONTENT_TYPES, normalized)
    ? EXTENSION_CONTENT_TYPES[normalized]
    : 'application/octet-stream';
}

export function computeAssetDigests(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const sha256 = crypto.createHash('sha256').update(bytes).digest();
  const md5Hex = crypto.createHash('md5').update(bytes).digest('hex');
  return {
    sha256Hex: sha256.toString('hex'),
    base64UrlSha256: sha256.toString('base64url'),
    md5Hex,
  };
}

function escapeSfvString(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      throw new Error(`SFV string contains non-printable ASCII byte 0x${code.toString(16)}`);
    }
  }
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function isSfvKeyStart(ch) {
  const code = ch.charCodeAt(0);
  return (code >= 0x61 && code <= 0x7a) || ch === '*';
}

function isSfvKeyChar(ch) {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    ch === '_' ||
    ch === '-' ||
    ch === '.' ||
    ch === '*'
  );
}

function parseSfvString(input, startIndex) {
  if (startIndex >= input.length || input[startIndex] !== '"') {
    throw new Error('Expected opening quote for SFV string');
  }
  let out = '';
  let i = startIndex + 1;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '"') {
      return { value: out, nextIndex: i + 1 };
    }
    if (ch === '\\') {
      i += 1;
      if (i >= input.length) {
        throw new Error('Unterminated escape in SFV string');
      }
      const esc = input[i];
      if (esc !== '"' && esc !== '\\') {
        throw new Error(`Invalid escape sequence \\${esc} in SFV string`);
      }
      out += esc;
      i += 1;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code > 0x7e) {
      throw new Error(`Invalid character 0x${code.toString(16)} in SFV string`);
    }
    out += ch;
    i += 1;
  }
  throw new Error('Unterminated SFV string');
}

function decodeStrictBase64(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) {
    throw new Error('Invalid base64 encoding in expo-signature sig');
  }
  if (!BASE64_STRICT_RE.test(value)) {
    throw new Error('Invalid base64 characters in expo-signature sig');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) {
    throw new Error('Non-canonical base64 padding in expo-signature sig');
  }
  return bytes;
}

export function formatExpoSignatureHeader({
  signatureBase64,
  keyId = DEFAULT_KEY_ID,
  alg = SIGNATURE_ALGORITHM,
}) {
  decodeStrictBase64(signatureBase64);
  if (typeof keyId !== 'string' || keyId.length === 0) {
    throw new Error('keyId must be a non-empty string');
  }
  if (typeof alg !== 'string' || alg.length === 0) {
    throw new Error('alg must be a non-empty string');
  }
  return `sig=${escapeSfvString(signatureBase64)}, keyid=${escapeSfvString(keyId)}, alg=${escapeSfvString(alg)}`;
}

export function parseExpoSignatureHeader(rawHeader) {
  if (typeof rawHeader !== 'string') {
    throw new Error('expo-signature header must be a string');
  }
  const input = rawHeader.trim();
  if (input.length === 0) {
    throw new Error('Empty expo-signature header');
  }

  const dict = new Map();
  let i = 0;
  while (i < input.length) {
    while (i < input.length && (input[i] === ' ' || input[i] === '\t')) {
      i += 1;
    }
    if (i >= input.length) {
      throw new Error('Trailing comma in expo-signature SFV dictionary');
    }

    const keyStart = i;
    if (!isSfvKeyStart(input[i])) {
      throw new Error(`Invalid SFV key start "${input[i]}"`);
    }
    i += 1;
    while (i < input.length && isSfvKeyChar(input[i])) {
      i += 1;
    }
    const key = input.slice(keyStart, i);
    if (dict.has(key)) {
      throw new Error(`Duplicate SFV key "${key}" in expo-signature`);
    }
    if (i >= input.length || input[i] !== '=') {
      throw new Error(`SFV key "${key}" in expo-signature must have a quoted string value`);
    }
    i += 1;
    if (i >= input.length || input[i] !== '"') {
      throw new Error(
        `SFV key "${key}" in expo-signature must be an SFV quoted string (byte sequences like :base64: are rejected)`,
      );
    }

    const parsed = parseSfvString(input, i);
    dict.set(key, parsed.value);
    i = parsed.nextIndex;

    while (i < input.length && (input[i] === ' ' || input[i] === '\t')) {
      i += 1;
    }
    if (i === input.length) {
      break;
    }
    if (input[i] !== ',') {
      throw new Error(`Expected ',' in expo-signature SFV dictionary, got "${input[i]}"`);
    }
    i += 1;
    if (i === input.length) {
      throw new Error('Trailing comma in expo-signature SFV dictionary');
    }
  }

  for (const key of dict.keys()) {
    if (key !== 'sig' && key !== 'keyid' && key !== 'alg') {
      throw new Error(`Unsupported key "${key}" in expo-signature`);
    }
  }

  const signatureBase64 = dict.get('sig');
  const keyId = dict.get('keyid');
  const alg = dict.get('alg');
  if (!signatureBase64) {
    throw new Error('expo-signature is missing required key "sig"');
  }
  if (!keyId) {
    throw new Error('expo-signature is missing required key "keyid"');
  }
  if (!alg) {
    throw new Error('expo-signature is missing required key "alg"');
  }

  const signatureBytes = decodeStrictBase64(signatureBase64);
  return {
    signatureBase64,
    signatureBytes,
    keyId,
    alg,
  };
}

export function signManifestBytes({
  manifestBytes,
  privateKeyPem,
  keyId = DEFAULT_KEY_ID,
  alg = SIGNATURE_ALGORITHM,
}) {
  if (alg !== SIGNATURE_ALGORITHM) {
    throw new Error(`Unsupported signature algorithm "${alg}": expected "${SIGNATURE_ALGORITHM}"`);
  }
  if (typeof keyId !== 'string' || keyId.trim().length === 0) {
    throw new Error('keyId must be a non-empty string');
  }
  if (typeof privateKeyPem !== 'string' && !Buffer.isBuffer(privateKeyPem)) {
    throw new Error('privateKeyPem must be a PEM string or Buffer');
  }

  const bytes = Buffer.isBuffer(manifestBytes) ? manifestBytes : Buffer.from(manifestBytes, 'utf8');
  if (bytes.length === 0) {
    throw new Error('manifestBytes must not be empty');
  }

  const privateKey = crypto.createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== 'rsa') {
    throw new Error(`Expected RSA private key, got "${String(privateKey.asymmetricKeyType)}"`);
  }
  const modulusLength = privateKey.asymmetricKeyDetails?.modulusLength ?? 0;
  if (modulusLength < 2048) {
    throw new Error(`RSA private key must be at least 2048 bits (got ${modulusLength})`);
  }

  const signatureBytes = crypto.sign('rsa-sha256', bytes, privateKey);
  const signatureBase64 = signatureBytes.toString('base64');
  const signatureHeader = formatExpoSignatureHeader({
    signatureBase64,
    keyId,
    alg,
  });

  return {
    signatureBase64,
    signatureHeader,
  };
}

function readDerElement(buf, offset, end) {
  if (offset >= end) {
    throw new Error('Truncated DER element');
  }
  const tag = buf[offset];
  let cursor = offset + 1;
  if (cursor >= end) {
    throw new Error('Truncated DER length');
  }
  const firstLenByte = buf[cursor];
  cursor += 1;
  let length;
  if ((firstLenByte & 0x80) === 0) {
    length = firstLenByte;
  } else {
    const numOctets = firstLenByte & 0x7f;
    if (numOctets === 0 || numOctets > 4 || cursor + numOctets > end) {
      throw new Error('Unsupported or truncated DER length');
    }
    length = 0;
    for (let i = 0; i < numOctets; i += 1) {
      length = (length << 8) | buf[cursor + i];
    }
    cursor += numOctets;
  }
  const valueEnd = cursor + length;
  if (valueEnd > end) {
    throw new Error('DER element exceeds parent bounds');
  }
  return { tag, valueStart: cursor, valueEnd, nextOffset: valueEnd };
}

function extractX509KeyUsageFirstByte(derBuffer) {
  const certSeq = readDerElement(derBuffer, 0, derBuffer.length);
  if (certSeq.tag !== 0x30) {
    return null;
  }
  const tbsSeq = readDerElement(derBuffer, certSeq.valueStart, certSeq.valueEnd);
  if (tbsSeq.tag !== 0x30) {
    return null;
  }
  let cursor = tbsSeq.valueStart;
  while (cursor < tbsSeq.valueEnd) {
    const field = readDerElement(derBuffer, cursor, tbsSeq.valueEnd);
    cursor = field.nextOffset;
    if (field.tag !== 0xa3) {
      continue;
    }
    const extListSeq = readDerElement(derBuffer, field.valueStart, field.valueEnd);
    if (extListSeq.tag !== 0x30) {
      return null;
    }
    let extCursor = extListSeq.valueStart;
    while (extCursor < extListSeq.valueEnd) {
      const extSeq = readDerElement(derBuffer, extCursor, extListSeq.valueEnd);
      extCursor = extSeq.nextOffset;
      if (extSeq.tag !== 0x30) {
        continue;
      }
      const oidElem = readDerElement(derBuffer, extSeq.valueStart, extSeq.valueEnd);
      if (oidElem.tag !== 0x06) {
        continue;
      }
      const oidBytes = derBuffer.subarray(oidElem.valueStart, oidElem.valueEnd);
      if (!oidBytes.equals(KEY_USAGE_OID_BYTES)) {
        continue;
      }
      let nextElem = readDerElement(derBuffer, oidElem.nextOffset, extSeq.valueEnd);
      if (nextElem.tag === 0x01) {
        nextElem = readDerElement(derBuffer, nextElem.nextOffset, extSeq.valueEnd);
      }
      if (nextElem.tag !== 0x04) {
        return null;
      }
      const bitString = readDerElement(derBuffer, nextElem.valueStart, nextElem.valueEnd);
      if (bitString.tag !== 0x03 || bitString.valueEnd - bitString.valueStart < 2) {
        return null;
      }
      const unusedBits = derBuffer[bitString.valueStart];
      if (unusedBits > 7) {
        return null;
      }
      return derBuffer[bitString.valueStart + 1];
    }
  }
  return null;
}

export function verifyManifestSignature({
  manifestBytes,
  signatureHeader,
  certificatePem,
  expectedKeyId = DEFAULT_KEY_ID,
  nowMs = Date.now(),
}) {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new Error(`Invalid nowMs "${String(nowMs)}": expected finite epoch milliseconds`);
  }
  const parsed = parseExpoSignatureHeader(signatureHeader);
  if (parsed.keyId !== expectedKeyId) {
    throw new Error(`Signature keyid "${parsed.keyId}" does not match expected "${expectedKeyId}"`);
  }
  if (parsed.alg !== SIGNATURE_ALGORITHM) {
    throw new Error(`Unsupported signature algorithm "${parsed.alg}"`);
  }
  const cert = new crypto.X509Certificate(certificatePem);
  const publicKey = cert.publicKey;
  if (publicKey.asymmetricKeyType !== 'rsa') {
    throw new Error(
      `Expected RSA public key in certificate, got "${String(publicKey.asymmetricKeyType)}"`,
    );
  }
  const modulusLength = publicKey.asymmetricKeyDetails?.modulusLength ?? 0;
  if (modulusLength < 2048) {
    throw new Error(`Certificate RSA public key must be at least 2048 bits (got ${modulusLength})`);
  }
  const validFromMs = cert.validFromDate
    ? cert.validFromDate.getTime()
    : Date.parse(cert.validFrom);
  const validToMs = cert.validToDate ? cert.validToDate.getTime() : Date.parse(cert.validTo);
  if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs)) {
    throw new Error('Certificate has invalid validFrom/validTo timestamps');
  }
  if (nowMs < validFromMs) {
    throw new Error(`Code-signing certificate is not valid until ${cert.validFrom}`);
  }
  if (nowMs > validToMs) {
    throw new Error(`Code-signing certificate expired at ${cert.validTo}`);
  }
  const keyUsageByte = extractX509KeyUsageFirstByte(cert.raw);
  if (keyUsageByte === null || (keyUsageByte & 0x80) === 0) {
    throw new Error('Code-signing certificate must include digitalSignature key usage');
  }
  const extendedKeyUsage = Array.isArray(cert.keyUsage) ? cert.keyUsage : [];
  if (!extendedKeyUsage.includes(CODE_SIGNING_EKU_OID)) {
    throw new Error(
      `Code-signing certificate must include codeSigning extended key usage (${CODE_SIGNING_EKU_OID})`,
    );
  }

  const bytes = Buffer.isBuffer(manifestBytes) ? manifestBytes : Buffer.from(manifestBytes, 'utf8');
  const valid = crypto.verify('rsa-sha256', bytes, publicKey, parsed.signatureBytes);
  return {
    valid,
    keyId: parsed.keyId,
    alg: parsed.alg,
    signatureBase64: parsed.signatureBase64,
  };
}

function normalizeBaseUrl(rawBaseUrl, allowInsecureHttp) {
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

function resolveContainedFile(rootRealPath, relativePath, label) {
  if (typeof relativePath !== 'string' || relativePath.trim().length === 0) {
    throw new Error(`${label} path is required`);
  }
  if (path.isAbsolute(relativePath) || relativePath.includes('\0')) {
    throw new Error(`${label} path "${relativePath}" must be a safe relative path`);
  }
  const candidate = path.resolve(rootRealPath, relativePath);
  const relFromRoot = path.relative(rootRealPath, candidate);
  if (
    relFromRoot === '' ||
    relFromRoot === '..' ||
    relFromRoot.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromRoot)
  ) {
    throw new Error(`${label} path "${relativePath}" escapes exportDir (path traversal rejected)`);
  }
  if (!fs.existsSync(candidate)) {
    throw new Error(`${label} file does not exist: ${relativePath}`);
  }
  const realCandidate = fs.realpathSync(candidate);
  const realRel = path.relative(rootRealPath, realCandidate);
  if (
    realRel === '' ||
    realRel === '..' ||
    realRel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(realRel)
  ) {
    throw new Error(`${label} path "${relativePath}" resolves outside exportDir`);
  }
  const stat = fs.statSync(realCandidate);
  if (!stat.isFile()) {
    throw new Error(`${label} path "${relativePath}" is not a regular file`);
  }
  return realCandidate;
}

function normalizeFileExtension(rawExt, fallbackPath) {
  const candidate =
    typeof rawExt === 'string' && rawExt.trim().length > 0
      ? rawExt.trim()
      : path.extname(fallbackPath || '');
  const stripped = candidate.replace(/^\.+/, '');
  if (!stripped || !SAFE_FILE_EXTENSION_RE.test(stripped)) {
    throw new Error(`Invalid asset file extension "${String(rawExt)}"`);
  }
  return `.${stripped}`;
}

export function loadExportMetadata({ exportDir, platform }) {
  if (typeof exportDir !== 'string' || exportDir.trim().length === 0) {
    throw new Error('exportDir is required');
  }
  if (!isValidPlatform(platform)) {
    throw new Error(`Invalid platform "${String(platform)}": expected "ios" or "android"`);
  }

  const rootRealPath = fs.realpathSync(path.resolve(exportDir));
  const metadataPath = resolveContainedFile(rootRealPath, 'metadata.json', 'metadata.json');
  let rawMetadata;
  try {
    rawMetadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Failed to parse metadata.json: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  const platformMeta = rawMetadata?.fileMetadata?.[platform];
  if (!platformMeta || typeof platformMeta !== 'object') {
    throw new Error(`metadata.json does not contain fileMetadata.${platform}`);
  }
  if (typeof platformMeta.bundle !== 'string' || platformMeta.bundle.trim().length === 0) {
    throw new Error(`metadata.json fileMetadata.${platform}.bundle is required`);
  }

  const bundleFilePath = resolveContainedFile(
    rootRealPath,
    platformMeta.bundle,
    `fileMetadata.${platform}.bundle`,
  );
  const bundleBytes = fs.readFileSync(bundleFilePath);
  const bundleDigests = computeAssetDigests(bundleBytes);
  const launchAsset = {
    relativePath: platformMeta.bundle,
    filePath: bundleFilePath,
    bytes: bundleBytes,
    size: bundleBytes.length,
    sha256Hex: bundleDigests.sha256Hex,
    base64UrlHash: bundleDigests.base64UrlSha256,
    md5Hex: bundleDigests.md5Hex,
    contentType: 'application/javascript',
    fileExtension: '.bundle',
  };

  const rawAssets = Array.isArray(platformMeta.assets) ? platformMeta.assets : [];
  const seenKeys = new Set();
  const assets = [];

  for (let idx = 0; idx < rawAssets.length; idx += 1) {
    const entry = rawAssets[idx];
    if (!entry || typeof entry !== 'object') {
      throw new Error(`Invalid asset entry at fileMetadata.${platform}.assets[${idx}]`);
    }
    const assetFilePath = resolveContainedFile(
      rootRealPath,
      entry.path,
      `fileMetadata.${platform}.assets[${idx}]`,
    );
    const fileExtension = normalizeFileExtension(entry.ext, entry.path);
    const bytes = fs.readFileSync(assetFilePath);
    const digests = computeAssetDigests(bytes);
    const dedupKey = `${digests.md5Hex}${fileExtension}`;
    if (seenKeys.has(dedupKey)) {
      continue;
    }
    seenKeys.add(dedupKey);

    assets.push({
      relativePath: entry.path,
      filePath: assetFilePath,
      bytes,
      size: bytes.length,
      sha256Hex: digests.sha256Hex,
      base64UrlHash: digests.base64UrlSha256,
      md5Hex: digests.md5Hex,
      contentType: inferAssetContentType(fileExtension),
      fileExtension,
    });
  }

  return {
    exportDir: rootRealPath,
    platform,
    launchAsset,
    assets,
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function buildProtocolV1Manifest({
  exportDir,
  platform,
  runtimeVersion,
  baseUrl,
  gitSha,
  publishSequence,
  updateId,
  createdAt = new Date().toISOString(),
  expoClient,
  metadata = {},
  allowInsecureHttp = false,
}) {
  if (!isValidPlatform(platform)) {
    throw new Error(`Invalid platform "${String(platform)}": expected "ios" or "android"`);
  }
  if (!isValidRuntimeVersion(runtimeVersion)) {
    throw new Error(`Invalid runtimeVersion "${String(runtimeVersion)}"`);
  }
  if (!isValidGitSha(gitSha)) {
    throw new Error(`Invalid gitSha "${String(gitSha)}": expected 40- or 64-char lowercase hex`);
  }
  if (!Number.isSafeInteger(publishSequence) || publishSequence <= 0) {
    throw new Error(
      `Invalid publishSequence "${String(publishSequence)}": expected positive integer`,
    );
  }
  const resolvedUpdateId =
    updateId !== undefined
      ? updateId
      : deriveDeterministicUpdateId({ platform, runtimeVersion, gitSha, publishSequence });
  if (!isValidUuid(resolvedUpdateId)) {
    throw new Error(`Invalid updateId "${String(resolvedUpdateId)}": expected canonical UUID`);
  }
  if (!isValidRfc3339Timestamp(createdAt)) {
    throw new Error(`Invalid createdAt "${String(createdAt)}": expected strict RFC 3339 timestamp`);
  }
  if (!isPlainObject(metadata)) {
    throw new Error('metadata must be a plain object');
  }
  if (expoClient !== undefined && !isPlainObject(expoClient)) {
    throw new Error('expoClient must be a plain object when provided');
  }

  const normalizedOrigin = normalizeBaseUrl(baseUrl, allowInsecureHttp);
  const exported = loadExportMetadata({ exportDir, platform });

  const assetsBySha256 = new Map();
  const registerUploadAsset = (item) => {
    const existing = assetsBySha256.get(item.sha256Hex);
    if (existing) {
      if (existing.contentType !== item.contentType) {
        throw new Error(
          `Conflicting contentType for identical asset SHA-256 ${item.sha256Hex}: "${existing.contentType}" vs "${item.contentType}"`,
        );
      }
      return;
    }
    assetsBySha256.set(item.sha256Hex, {
      sha256Hex: item.sha256Hex,
      base64UrlHash: item.base64UrlHash,
      md5Hex: item.md5Hex,
      contentType: item.contentType,
      filePath: item.filePath,
      bytes: item.bytes,
      size: item.size,
    });
  };

  registerUploadAsset(exported.launchAsset);
  for (const asset of exported.assets) {
    registerUploadAsset(asset);
  }

  const baseExpoClient = expoClient ? { ...expoClient } : {};
  const baseExpoClientExtra = isPlainObject(baseExpoClient.extra)
    ? { ...baseExpoClient.extra }
    : {};
  const baseOutpostBuild = isPlainObject(baseExpoClientExtra.outpostBuild)
    ? { ...baseExpoClientExtra.outpostBuild }
    : {};

  const manifest = {
    id: resolvedUpdateId,
    createdAt,
    runtimeVersion,
    launchAsset: {
      hash: exported.launchAsset.base64UrlHash,
      key: exported.launchAsset.md5Hex,
      contentType: exported.launchAsset.contentType,
      fileExtension: exported.launchAsset.fileExtension,
      url: `${normalizedOrigin}/api/assets/${exported.launchAsset.sha256Hex}`,
    },
    assets: exported.assets.map((asset) => ({
      hash: asset.base64UrlHash,
      key: asset.md5Hex,
      contentType: asset.contentType,
      fileExtension: asset.fileExtension,
      url: `${normalizedOrigin}/api/assets/${asset.sha256Hex}`,
    })),
    metadata: { ...metadata },
    extra: {
      expoClient: {
        ...baseExpoClient,
        extra: {
          ...baseExpoClientExtra,
          outpostBuild: {
            ...baseOutpostBuild,
            gitSha,
            platform,
            publishSequence,
          },
        },
      },
    },
  };

  const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
  return {
    manifest,
    manifestBytes,
    assetsBySha256,
  };
}

export function buildSignedOtaBundle({
  exportDir,
  platform,
  runtimeVersion,
  baseUrl,
  gitSha,
  publishSequence,
  privateKeyPem,
  certificatePem,
  keyId = DEFAULT_KEY_ID,
  updateId,
  createdAt,
  expoClient,
  metadata,
  allowInsecureHttp = false,
  nowMs,
}) {
  const built = buildProtocolV1Manifest({
    exportDir,
    platform,
    runtimeVersion,
    baseUrl,
    gitSha,
    publishSequence,
    updateId,
    createdAt,
    expoClient,
    metadata,
    allowInsecureHttp,
  });

  const signed = signManifestBytes({
    manifestBytes: built.manifestBytes,
    privateKeyPem,
    keyId,
    alg: SIGNATURE_ALGORITHM,
  });

  if (certificatePem !== undefined) {
    const verification = verifyManifestSignature({
      manifestBytes: built.manifestBytes,
      signatureHeader: signed.signatureHeader,
      certificatePem,
      expectedKeyId: keyId,
      ...(nowMs !== undefined ? { nowMs } : {}),
    });
    if (!verification.valid) {
      throw new Error('Generated RSA-SHA256 signature failed verification against certificatePem');
    }
  }

  const publishMetadata = {
    platform,
    runtimeVersion,
    updateId: built.manifest.id,
    gitSha,
    publishSequence,
    signature: signed.signatureHeader,
  };

  return {
    manifest: built.manifest,
    manifestBytes: built.manifestBytes,
    assetsBySha256: built.assetsBySha256,
    signatureBase64: signed.signatureBase64,
    signatureHeader: signed.signatureHeader,
    publishMetadata,
  };
}

function usage() {
  return [
    'Usage:',
    '  node mobile/scripts/ota-signer.mjs sign [options]',
    '  node mobile/scripts/ota-signer.mjs derive-update-id --platform <ios|android> --runtime-version <str> --git-sha <hex> --publish-sequence <int>',
    '',
    'Builds an Expo Updates Protocol v1 manifest from `expo export` output and signs it offline using RSA-SHA256 (Node built-ins only).',
    '',
    'Options:',
    '  --export-dir <dir>          Directory containing `expo export` metadata.json and assets.',
    '  --platform <ios|android>    Target mobile platform.',
    '  --runtime-version <str>     Runtime version / fingerprint string.',
    '  --base-url <url>            Updates server origin (HTTPS required unless --allow-insecure-http).',
    '  --git-sha <hex>             40- or 64-char lowercase Git commit SHA.',
    '  --publish-sequence <int>    Strictly positive monotonic publish sequence.',
    '  --private-key-file <path>   PEM file holding the RSA private key (or set OUTPOST_OTA_SIGNING_PRIVATE_KEY_PEM).',
    '  --certificate-file <path>   Optional public X.509 certificate PEM for immediate self-verification.',
    '  --key-id <str>              Signing keyid (default: main).',
    '  --update-id <uuid>          Optional deterministic UUID (defaults to SHA-256 derived UUID).',
    '  --created-at <iso>          Optional strict RFC 3339 timestamp.',
    '  --expo-client-file <path>   Optional JSON file providing base extra.expoClient config.',
    '  --output-dir <dir>          Optional directory to write manifest.json, signature.txt, and publish-metadata.json.',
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

function parseCliArgs(args) {
  if (args.length === 0 || args[0] === '-h' || args[0] === '--help') {
    return { help: true };
  }
  const command = args[0];
  if (command !== 'sign' && command !== 'derive-update-id') {
    throw new Error(`Unknown command "${command}": expected "sign" or "derive-update-id"`);
  }

  const opts = {
    help: false,
    command,
    allowInsecureHttp: false,
  };

  const valueFlags = new Map([
    ['--export-dir', 'exportDir'],
    ['--platform', 'platform'],
    ['--runtime-version', 'runtimeVersion'],
    ['--base-url', 'baseUrl'],
    ['--git-sha', 'gitSha'],
    ['--publish-sequence', 'publishSequence'],
    ['--private-key-file', 'privateKeyFile'],
    ['--certificate-file', 'certificateFile'],
    ['--key-id', 'keyId'],
    ['--update-id', 'updateId'],
    ['--created-at', 'createdAt'],
    ['--expo-client-file', 'expoClientFile'],
    ['--output-dir', 'outputDir'],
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

function main() {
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
    if (opts.command === 'derive-update-id') {
      const updateId = deriveDeterministicUpdateId({
        platform: opts.platform,
        runtimeVersion: opts.runtimeVersion,
        gitSha: opts.gitSha,
        publishSequence: parsePositiveInt(opts.publishSequence, '--publish-sequence'),
      });
      process.stdout.write(`${updateId}\n`);
      return;
    }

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

    const bundle = buildSignedOtaBundle({
      exportDir: opts.exportDir,
      platform: opts.platform,
      runtimeVersion: opts.runtimeVersion,
      baseUrl: opts.baseUrl,
      gitSha: opts.gitSha,
      publishSequence: parsePositiveInt(opts.publishSequence, '--publish-sequence'),
      privateKeyPem,
      certificatePem,
      keyId: opts.keyId ?? DEFAULT_KEY_ID,
      updateId: opts.updateId,
      createdAt: opts.createdAt,
      expoClient,
      allowInsecureHttp: opts.allowInsecureHttp,
    });

    if (opts.outputDir) {
      fs.mkdirSync(opts.outputDir, { recursive: true });
      fs.writeFileSync(path.join(opts.outputDir, 'manifest.json'), bundle.manifestBytes);
      fs.writeFileSync(path.join(opts.outputDir, 'signature.txt'), `${bundle.signatureHeader}\n`);
      fs.writeFileSync(
        path.join(opts.outputDir, 'publish-metadata.json'),
        `${JSON.stringify(bundle.publishMetadata, null, 2)}\n`,
      );
    }

    process.stdout.write(
      `${JSON.stringify({
        publishMetadata: bundle.publishMetadata,
        assetCount: bundle.assetsBySha256.size,
        manifestByteLength: bundle.manifestBytes.length,
      })}\n`,
    );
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
  main();
}
