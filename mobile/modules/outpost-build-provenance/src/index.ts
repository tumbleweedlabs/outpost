import { requireOptionalNativeModule } from 'expo-modules-core';

import type { BuildChannel, NativeBuildProvenance, OutpostBuildProvenanceBridge } from './types';

export { createMemoryOutpostBuildProvenanceBridge } from './memory-bridge';
export type { MemoryOutpostBuildProvenanceBridge } from './memory-bridge';
export type * from './types';

export const OUTPOST_IOS_NATIVE_GIT_SHA_PLIST_KEY = 'OutpostNativeGitSha';
export const OUTPOST_IOS_BUILD_CHANNEL_PLIST_KEY = 'OutpostBuildChannel';
export const OUTPOST_ANDROID_NATIVE_GIT_SHA_META_KEY =
  'com.tumbleweedlabs.outpost.NATIVE_GIT_SHA';
export const OUTPOST_ANDROID_BUILD_CHANNEL_META_KEY =
  'com.tumbleweedlabs.outpost.BUILD_CHANNEL';

const VALID_CHANNELS = new Set<BuildChannel>(['development', 'dogfood', 'release']);
const GIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

const EMPTY_PROVENANCE: NativeBuildProvenance = Object.freeze({
  nativeGitSha: null,
  buildChannel: null,
});

interface RawOutpostBuildProvenanceNativeModule {
  getNativeBuildProvenance(): Record<string, unknown> | null;
}

function getNativeModule(): RawOutpostBuildProvenanceNativeModule | null {
  return requireOptionalNativeModule<RawOutpostBuildProvenanceNativeModule>(
    'OutpostBuildProvenance',
  );
}

function parseGitSha(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return GIT_SHA_PATTERN.test(trimmed) ? trimmed.toLowerCase() : null;
}

function parseBuildChannel(value: unknown): BuildChannel | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase() as BuildChannel;
  return VALID_CHANNELS.has(normalized) ? normalized : null;
}

function parseNativeProvenance(raw: Record<string, unknown> | null): NativeBuildProvenance {
  if (!raw || typeof raw !== 'object') {
    return EMPTY_PROVENANCE;
  }
  return {
    nativeGitSha: parseGitSha(raw.nativeGitSha),
    buildChannel: parseBuildChannel(raw.buildChannel),
  };
}

/**
 * Returns `true` when the native `OutpostBuildProvenance` module is linked into this runtime.
 */
export function isOutpostBuildProvenanceAvailable(): boolean {
  return getNativeModule() !== null;
}

/**
 * Creates a bridge over the native `OutpostBuildProvenance` module.
 * Reads strictly from native binary metadata (`Info.plist` on iOS, `<meta-data>` on Android)
 * so OTA JS manifests can never overwrite the native binary's commit SHA or build channel.
 */
export function createNativeOutpostBuildProvenanceBridge(): OutpostBuildProvenanceBridge {
  return {
    isAvailable(): boolean {
      return isOutpostBuildProvenanceAvailable();
    },
    getNativeBuildProvenance(): NativeBuildProvenance {
      const native = getNativeModule();
      if (!native || typeof native.getNativeBuildProvenance !== 'function') {
        return EMPTY_PROVENANCE;
      }
      return parseNativeProvenance(native.getNativeBuildProvenance());
    },
  };
}

const defaultBridge = createNativeOutpostBuildProvenanceBridge();

export function getNativeBuildProvenance(): NativeBuildProvenance {
  return defaultBridge.getNativeBuildProvenance();
}
