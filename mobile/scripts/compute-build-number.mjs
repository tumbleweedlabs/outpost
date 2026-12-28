#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Google Play enforces a hard maximum versionCode of 2,100,000,000.
export const MAX_BUILD_NUMBER = 2_100_000_000;

// Fixed Outpost build-number epoch: 2025-01-01T00:00:00.000Z.
export const OUTPOST_BUILD_EPOCH_MS = Date.UTC(2025, 0, 1, 0, 0, 0);
const OUTPOST_BUILD_EPOCH_SEC = Math.floor(OUTPOST_BUILD_EPOCH_MS / 1000);

// Even base strictly greater than legacy ~30M minute-resolution build numbers.
export const BUILD_NUMBER_BASE = 40_000_000;

// Channel parity interleaves 1-second slots so concurrent dogfood (even) and
// release (odd) builds cannot collide in the same second.
export const CHANNEL_PARITY = Object.freeze({
  dogfood: 0,
  release: 1,
});

const DEFAULT_CHANNEL = 'release';
const POSITIVE_INT_PATTERN = /^[1-9][0-9]*$/;

export function parseChannel(raw, source = '--channel') {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${source}: expected "dogfood" or "release".`);
  }

  const trimmed = raw.trim();
  if (!Object.prototype.hasOwnProperty.call(CHANNEL_PARITY, trimmed)) {
    throw new Error(
      `Invalid ${source} "${raw}": expected "dogfood" or "release".`,
    );
  }

  return trimmed;
}

export function parseBuildNumber(raw, source = 'OUTPOST_MOBILE_BUILD_NUMBER') {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new Error(
      `Invalid ${source}: expected a positive integer <= ${MAX_BUILD_NUMBER}.`,
    );
  }

  const trimmed = String(raw).trim();
  if (!POSITIVE_INT_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid ${source} "${String(raw)}": must be a positive integer <= ${MAX_BUILD_NUMBER}.`,
    );
  }

  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_BUILD_NUMBER) {
    throw new Error(
      `Invalid ${source} "${trimmed}": must be a positive integer <= ${MAX_BUILD_NUMBER}.`,
    );
  }

  return parsed;
}

function parseMinBuildNumber(raw, source = 'minBuildNumber') {
  if (raw === undefined || raw === null) {
    return null;
  }

  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new Error(
      `Invalid ${source}: expected 0, empty, or a positive integer <= ${MAX_BUILD_NUMBER}.`,
    );
  }

  const trimmed = String(raw).trim();
  if (trimmed.length === 0 || trimmed === '0') {
    return null;
  }

  return parseBuildNumber(trimmed, source);
}

export function computeBuildNumber({
  nowMs = Date.now(),
  channel,
  minBuildNumber,
  env = process.env,
} = {}) {
  const hasExplicitChannel = channel !== undefined;
  const resolvedChannel = hasExplicitChannel
    ? parseChannel(channel, 'channel')
    : DEFAULT_CHANNEL;
  const parity = CHANNEL_PARITY[resolvedChannel];
  const resolvedFloor = parseMinBuildNumber(minBuildNumber, 'minBuildNumber');

  const overrideRaw = env?.OUTPOST_MOBILE_BUILD_NUMBER;
  if (overrideRaw !== undefined && String(overrideRaw).trim().length > 0) {
    const overrideValue = parseBuildNumber(overrideRaw, 'OUTPOST_MOBILE_BUILD_NUMBER');
    if (hasExplicitChannel && overrideValue % 2 !== parity) {
      const expectedParity = parity === 0 ? 'even' : 'odd';
      throw new Error(
        `Invalid OUTPOST_MOBILE_BUILD_NUMBER ${overrideValue} for channel "${resolvedChannel}": must be an ${expectedParity} integer.`,
      );
    }
    if (resolvedFloor !== null && overrideValue <= resolvedFloor) {
      throw new Error(
        `Stale OUTPOST_MOBILE_BUILD_NUMBER ${overrideValue}: must be strictly greater than minBuildNumber ${resolvedFloor}.`,
      );
    }
    return overrideValue;
  }

  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new Error(`Invalid timestamp nowMs: ${String(nowMs)}.`);
  }

  const elapsedSeconds = Math.floor(nowMs / 1000) - OUTPOST_BUILD_EPOCH_SEC;
  if (elapsedSeconds < 0) {
    const date = new Date(nowMs);
    const label = Number.isNaN(date.getTime()) ? String(nowMs) : date.toISOString();
    throw new Error(
      `Timestamp ${label} is before Outpost build epoch 2025-01-01T00:00:00.000Z.`,
    );
  }

  let buildNumber = BUILD_NUMBER_BASE + elapsedSeconds * 2 + parity;
  if (resolvedFloor !== null && buildNumber <= resolvedFloor) {
    const firstAboveFloor = resolvedFloor + 1;
    buildNumber =
      firstAboveFloor % 2 === parity ? firstAboveFloor : firstAboveFloor + 1;
  }

  if (!Number.isSafeInteger(buildNumber) || buildNumber > MAX_BUILD_NUMBER) {
    throw new Error(
      `Computed ${resolvedChannel} build number ${String(buildNumber)} exceeds Google Play ceiling ${MAX_BUILD_NUMBER}.`,
    );
  }

  return buildNumber;
}

function usage() {
  return [
    'Usage: node mobile/scripts/compute-build-number.mjs [--channel dogfood|release] [--min-build-number <int>] [--help]',
    '',
    'Computes a monotonic 1-second channel-interleaved mobile build number for iOS CFBundleVersion and Android versionCode:',
    `  ${BUILD_NUMBER_BASE} + 2 * floor((UTC Unix seconds) - 2025-01-01T00:00:00Z) + parity (dogfood=0, release=1)`,
    `  Capped at Google Play versionCode ceiling ${MAX_BUILD_NUMBER}.`,
    '',
    'Options:',
    '  --channel <dogfood|release>   Target build channel (default: release; dogfood=even, release=odd).',
    `  --min-build-number <int>      Enforced high-water floor (0 or empty = no floor; 1..${MAX_BUILD_NUMBER} advances to next strictly higher same-parity integer).`,
    '  -h, --help                    Show this help message.',
    '',
    'Environment:',
    `  OUTPOST_MOBILE_BUILD_NUMBER   Optional positive integer override (1..${MAX_BUILD_NUMBER}; must match channel parity when --channel is specified and be > --min-build-number when set).`,
  ].join('\n');
}

function parseCliArgs(args) {
  let channel;
  let minBuildNumber;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }

    if (arg === '--channel' || arg.startsWith('--channel=')) {
      if (channel !== undefined) {
        throw new Error('Duplicate argument: --channel');
      }
      if (arg === '--channel') {
        if (i + 1 >= args.length || args[i + 1].trim().length === 0 || args[i + 1].startsWith('-')) {
          throw new Error('Missing value for --channel');
        }
        channel = args[i + 1];
        i += 1;
      } else {
        const value = arg.slice('--channel='.length);
        if (value.trim().length === 0 || value.startsWith('-')) {
          throw new Error('Missing value for --channel');
        }
        channel = value;
      }
      continue;
    }

    if (arg === '--min-build-number' || arg.startsWith('--min-build-number=')) {
      if (minBuildNumber !== undefined) {
        throw new Error('Duplicate argument: --min-build-number');
      }
      if (arg === '--min-build-number') {
        if (i + 1 >= args.length || args[i + 1] === '-h' || args[i + 1].startsWith('--')) {
          throw new Error('Missing value for --min-build-number');
        }
        minBuildNumber = args[i + 1];
        i += 1;
      } else {
        const value = arg.slice('--min-build-number='.length);
        if (value === '-h' || value.startsWith('--')) {
          throw new Error('Missing value for --min-build-number');
        }
        minBuildNumber = value;
      }
      continue;
    }

    throw new Error(`Unexpected argument: ${arg}`);
  }

  return { help, channel, minBuildNumber };
}

function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage());
    process.exit(2);
  }

  if (parsed.help) {
    console.log(usage());
    return;
  }

  try {
    const buildNumber = computeBuildNumber({
      channel: parsed.channel,
      minBuildNumber: parsed.minBuildNumber,
    });
    process.stdout.write(`${buildNumber}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
