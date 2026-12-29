#!/usr/bin/env node
/**
 * Shared CI & release fingerprint helper for Outpost mobile.
 *
 * Delegates directly to `expo/fingerprint` (asserting identity with
 * `@expo/fingerprint`), which auto-discovers `mobile/fingerprint.config.js`
 * identically to Expo's native Xcode/Gradle `expo-updates` runtimeVersion
 * resolution.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_MOBILE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_FINGERPRINT_CONFIG_PATH = path.join(DEFAULT_MOBILE_ROOT, 'fingerprint.config.js');
const requireFromHere = createRequire(import.meta.url);
const VALID_PLATFORMS = Object.freeze(['ios', 'android']);
const VALID_PROFILES = Object.freeze(['dogfood', 'ambient']);
export const DOGFOOD_PROFILE_PLACEHOLDER_SHA = '0000000000000000000000000000000000000000';

function resolveRealRoot(mobileRoot) {
  const resolved = path.resolve(mobileRoot);
  return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
}

function loadFingerprintModules(mobileRoot) {
  const req = createRequire(path.join(mobileRoot, 'package.json'));
  const expoFingerprint = req('expo/fingerprint');
  const directFingerprint = req('@expo/fingerprint');
  if (expoFingerprint !== directFingerprint) {
    throw new Error(
      'expo/fingerprint and @expo/fingerprint resolved to different module instances; ' +
        'ensure mobile/node_modules has a single unified @expo/fingerprint package.',
    );
  }
  const expoConfig = req('expo/config');
  return { Fingerprint: expoFingerprint, expoConfig };
}

export function loadNativeCompatMarker(mobileRoot = DEFAULT_MOBILE_ROOT) {
  const { loadNativeCompatMarker: loadMarker } = requireFromHere(DEFAULT_FINGERPRINT_CONFIG_PATH);
  return loadMarker(resolveRealRoot(mobileRoot));
}

function resolveProfileEnv(profile, explicitEnv) {
  if (!VALID_PROFILES.includes(profile)) {
    throw new Error(
      `Invalid profile "${String(profile)}". Expected "dogfood" or "ambient".`,
    );
  }

  const baseEnv = explicitEnv ? { ...process.env, ...explicitEnv } : { ...process.env };
  if (profile === 'ambient') {
    const appVariant = (baseEnv.APP_VARIANT ?? 'development').trim() || 'development';
    const dogfoodOtaEnabled = String(baseEnv.OUTPOST_MOBILE_DOGFOOD_OTA ?? '').trim() === '1';
    return {
      envOverrides: explicitEnv ?? null,
      appVariant,
      dogfoodOtaEnabled,
    };
  }

  // `dogfood` profile: enforce production + OUTPOST_MOBILE_DOGFOOD_OTA=1 and
  // reject conflicting ambient/caller env vars instead of silently overriding.
  const rawVariant = baseEnv.APP_VARIANT;
  if (rawVariant !== undefined && String(rawVariant).trim() !== '' && String(rawVariant).trim() !== 'production') {
    throw new Error(
      `Profile "dogfood" conflicts with APP_VARIANT="${String(rawVariant)}" (expected "production" or unset).`,
    );
  }
  const rawDogfood = baseEnv.OUTPOST_MOBILE_DOGFOOD_OTA;
  if (rawDogfood !== undefined && String(rawDogfood).trim() !== '' && String(rawDogfood).trim() !== '1') {
    throw new Error(
      `Profile "dogfood" conflicts with OUTPOST_MOBILE_DOGFOOD_OTA="${String(rawDogfood)}" (expected "1" or unset).`,
    );
  }
  const rawChannel = baseEnv.OUTPOST_MOBILE_BUILD_CHANNEL;
  if (rawChannel !== undefined && String(rawChannel).trim() !== '' && String(rawChannel).trim().toLowerCase() !== 'dogfood') {
    throw new Error(
      `Profile "dogfood" conflicts with OUTPOST_MOBILE_BUILD_CHANNEL="${String(rawChannel)}" (expected "dogfood" or unset).`,
    );
  }

  const rawGitSha = baseEnv.OUTPOST_MOBILE_GIT_SHA;
  const effectiveGitSha =
    rawGitSha !== undefined && String(rawGitSha).trim() !== ''
      ? String(rawGitSha).trim()
      : DOGFOOD_PROFILE_PLACEHOLDER_SHA;

  return {
    envOverrides: {
      ...(explicitEnv ?? {}),
      APP_VARIANT: 'production',
      OUTPOST_MOBILE_DOGFOOD_OTA: '1',
      OUTPOST_MOBILE_GIT_SHA: effectiveGitSha,
    },
    appVariant: 'production',
    dogfoodOtaEnabled: true,
  };
}

/**
 * Temporarily mutates `process.env` while running `fn` and restores prior
 * values on exit. Callers must NOT run concurrent calls with differing `env`
 * or `profile` options in the same Node process (serialize or use child
 * processes).
 */
async function withAppliedEnv(envOverrides, fn) {
  if (!envOverrides) {
    return await fn();
  }
  const keys = Object.keys(envOverrides);
  const saved = {};
  for (const key of keys) {
    saved[key] = process.env[key];
    const value = envOverrides[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  }
}

function assertFingerprintHasExpoConfigAndPlugins(fingerprint, platform) {
  const sources = Array.isArray(fingerprint?.sources) ? fingerprint.sources : [];
  const hasExpoConfig = sources.some(
    (source) => source.type === 'contents' && source.id === 'expoConfig' && source.hash != null,
  );
  if (!hasExpoConfig) {
    throw new Error(
      `Computed ${platform} fingerprint is missing the "expoConfig" source (app.config.ts likely failed to load).`,
    );
  }
  const hasLocalPlugins = sources.some(
    (source) =>
      Array.isArray(source.reasons) &&
      source.reasons.includes('expoConfigPlugins') &&
      source.hash != null,
  );
  if (!hasLocalPlugins) {
    throw new Error(
      `Computed ${platform} fingerprint is missing "expoConfigPlugins" sources (local Expo plugins were not hashed).`,
    );
  }
}

/**
 * Computes the shared `@expo/fingerprint` hash for one platform.
 *
 * Note: Temporarily mutates `process.env` when applying `profile`/`env`
 * overrides. Do not invoke concurrently with differing env/profile options in
 * the same Node process; serialize calls or spawn child processes.
 */
export async function computePlatformFingerprint({
  mobileRoot = DEFAULT_MOBILE_ROOT,
  platform,
  profile = 'dogfood',
  env,
  includeSources = false,
  silent = true,
}) {
  if (!VALID_PLATFORMS.includes(platform)) {
    throw new Error(
      `Invalid platform "${String(platform)}". Expected "ios" or "android".`,
    );
  }
  const resolvedRoot = resolveRealRoot(mobileRoot);
  const marker = loadNativeCompatMarker(resolvedRoot);
  const { Fingerprint, expoConfig } = loadFingerprintModules(resolvedRoot);
  const { envOverrides, appVariant, dogfoodOtaEnabled } = resolveProfileEnv(profile, env);

  const fingerprint = await withAppliedEnv(envOverrides, async () => {
    // Evaluate app.config.ts explicitly BEFORE hashing so any config error
    // throws immediately rather than being swallowed as a console.warn by
    // @expo/fingerprint's config loader subprocess.
    expoConfig.getConfig(resolvedRoot, {
      isPublicConfig: false,
      isModdedConfig: false,
      skipSDKVersionRequirement: true,
    });

    const computed = await Fingerprint.createFingerprintAsync(resolvedRoot, {
      platforms: [platform],
      silent,
    });
    assertFingerprintHasExpoConfigAndPlugins(computed, platform);
    return computed;
  });

  return {
    platform,
    profile,
    appVariant,
    dogfoodOtaEnabled,
    hash: fingerprint.hash,
    nativeCompatVersion: marker.nativeCompatVersion,
    ...(includeSources ? { sources: fingerprint.sources } : {}),
  };
}

/**
 * Computes shared `@expo/fingerprint` hashes for one or both platforms.
 *
 * Note: Temporarily mutates `process.env` when applying `profile`/`env`
 * overrides. Do not invoke concurrently with differing env/profile options in
 * the same Node process; serialize calls or spawn child processes.
 */
export async function computeFingerprints({
  mobileRoot = DEFAULT_MOBILE_ROOT,
  platform = 'all',
  profile = 'dogfood',
  env,
  includeSources = false,
  silent = true,
} = {}) {
  if (platform !== 'all' && !VALID_PLATFORMS.includes(platform)) {
    throw new Error(
      `Invalid platform "${String(platform)}". Expected "all", "ios", or "android".`,
    );
  }
  const resolvedRoot = resolveRealRoot(mobileRoot);
  const marker = loadNativeCompatMarker(resolvedRoot);
  const { appVariant, dogfoodOtaEnabled } = resolveProfileEnv(profile, env);
  const targetPlatforms = platform === 'all' ? VALID_PLATFORMS : [platform];
  const platforms = {};

  for (const target of targetPlatforms) {
    const result = await computePlatformFingerprint({
      mobileRoot: resolvedRoot,
      platform: target,
      profile,
      env,
      includeSources,
      silent,
    });
    platforms[target] = {
      hash: result.hash,
      ...(includeSources ? { sources: result.sources } : {}),
    };
  }

  return {
    profile,
    appVariant,
    dogfoodOtaEnabled,
    nativeCompatVersion: marker.nativeCompatVersion,
    platforms,
  };
}

function usage() {
  return [
    'Usage: node mobile/scripts/compute-fingerprint.mjs [options]',
    '',
    'Options:',
    '  --platform <all|ios|android>  Target platform(s) (default: all)',
    '  --profile <dogfood|ambient>   Config profile: "dogfood" (default, enforces production+OTA) or "ambient" (uses caller env)',
    '  --mobile-root <path>          Path to mobile/ directory',
    '  --json                        Output machine-readable JSON',
    '  --sources                     Include fingerprint source details (with --json)',
    '  -h, --help                    Show this help text',
  ].join('\n');
}

function requireArgValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function parseCliArgs(argv) {
  const opts = {
    platform: 'all',
    profile: 'dogfood',
    json: false,
    includeSources: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--platform':
        opts.platform = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--profile':
        opts.profile = requireArgValue(argv, i, arg);
        i += 1;
        break;
      case '--mobile-root':
        opts.mobileRoot = path.resolve(requireArgValue(argv, i, arg));
        i += 1;
        break;
      case '--json':
        opts.json = true;
        break;
      case '--sources':
        opts.includeSources = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (opts.platform !== 'all' && !VALID_PLATFORMS.includes(opts.platform)) {
    throw new Error(
      `Invalid --platform "${opts.platform}". Expected "all", "ios", or "android".`,
    );
  }
  if (!VALID_PROFILES.includes(opts.profile)) {
    throw new Error(
      `Invalid --profile "${opts.profile}". Expected "dogfood" or "ambient".`,
    );
  }
  return opts;
}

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
    const result = await computeFingerprints({
      mobileRoot: opts.mobileRoot,
      platform: opts.platform,
      profile: opts.profile,
      includeSources: opts.includeSources,
    });
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (opts.platform === 'ios' || opts.platform === 'android') {
      console.log(result.platforms[opts.platform].hash);
      return;
    }
    for (const target of VALID_PLATFORMS) {
      console.log(`${target}=${result.platforms[target].hash}`);
    }
  } catch (error) {
    console.error(
      `compute-fingerprint failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(
      `compute-fingerprint failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
