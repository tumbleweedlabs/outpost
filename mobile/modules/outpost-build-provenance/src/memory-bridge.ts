import type { BuildChannel, NativeBuildProvenance, OutpostBuildProvenanceBridge } from './types';

export interface MemoryOutpostBuildProvenanceBridge extends OutpostBuildProvenanceBridge {
  setNativeBuildProvenance(next: Partial<NativeBuildProvenance>): void;
}

const VALID_CHANNELS = new Set<BuildChannel>(['development', 'dogfood', 'release']);
const GIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

function normalizeSha(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return GIT_SHA_PATTERN.test(trimmed) ? trimmed.toLowerCase() : null;
}

function normalizeChannel(value: BuildChannel | null | undefined): BuildChannel | null {
  if (typeof value !== 'string') {
    return null;
  }
  const lowered = value.trim().toLowerCase() as BuildChannel;
  return VALID_CHANNELS.has(lowered) ? lowered : null;
}

export function createMemoryOutpostBuildProvenanceBridge(
  initial: Partial<NativeBuildProvenance> = {},
): MemoryOutpostBuildProvenanceBridge {
  let current: NativeBuildProvenance = {
    nativeGitSha: normalizeSha(initial.nativeGitSha),
    buildChannel: normalizeChannel(initial.buildChannel),
  };

  return {
    isAvailable(): boolean {
      return true;
    },
    getNativeBuildProvenance(): NativeBuildProvenance {
      return current;
    },
    setNativeBuildProvenance(next: Partial<NativeBuildProvenance>): void {
      current = {
        nativeGitSha:
          'nativeGitSha' in next ? normalizeSha(next.nativeGitSha) : current.nativeGitSha,
        buildChannel:
          'buildChannel' in next ? normalizeChannel(next.buildChannel) : current.buildChannel,
      };
    },
  };
}
