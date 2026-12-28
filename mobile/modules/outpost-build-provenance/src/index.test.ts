import { requireOptionalNativeModule } from 'expo-modules-core';

import {
  createMemoryOutpostBuildProvenanceBridge,
  createNativeOutpostBuildProvenanceBridge,
  getNativeBuildProvenance,
  isOutpostBuildProvenanceAvailable,
} from './index';

jest.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: jest.fn(),
}));

const mockedRequire = requireOptionalNativeModule as jest.MockedFunction<
  typeof requireOptionalNativeModule
>;

beforeEach(() => {
  mockedRequire.mockReset();
});

describe('outpost-build-provenance native bridge', () => {
  it('returns null fields safely when the native module is not linked', () => {
    mockedRequire.mockReturnValue(null);

    expect(isOutpostBuildProvenanceAvailable()).toBe(false);
    expect(getNativeBuildProvenance()).toEqual({
      nativeGitSha: null,
      buildChannel: null,
    });
  });

  it('reads and normalizes immutable nativeGitSha and buildChannel from native binary metadata', () => {
    mockedRequire.mockReturnValue({
      getNativeBuildProvenance: jest.fn().mockReturnValue({
        nativeGitSha: '  0012345ABCDEF  ',
        buildChannel: 'DOGFOOD',
      }),
    });

    expect(isOutpostBuildProvenanceAvailable()).toBe(true);
    expect(getNativeBuildProvenance()).toEqual({
      nativeGitSha: '0012345abcdef',
      buildChannel: 'dogfood',
    });
  });

  it('sanitizes malformed or unexpected values returned from native metadata', () => {
    mockedRequire.mockReturnValue({
      getNativeBuildProvenance: jest.fn().mockReturnValue({
        nativeGitSha: 'xyz-not-hex',
        buildChannel: 'beta',
      }),
    });

    expect(getNativeBuildProvenance()).toEqual({
      nativeGitSha: null,
      buildChannel: null,
    });
  });

  it('keeps returning immutable native SHA A while an active OTA manifest carries SHA B', () => {
    const nativeShaA = 'aaaaaaa1111111aaaaaaa1111111aaaaaaa11111';
    const otaManifestShaB = 'bbbbbbb2222222bbbbbbb2222222bbbbbbb22222';

    mockedRequire.mockReturnValue({
      getNativeBuildProvenance: jest.fn().mockReturnValue({
        nativeGitSha: nativeShaA,
        buildChannel: 'dogfood',
      }),
    });

    // Simulate an active OTA manifest replacing Expo config extra.outpostBuild.gitSha with SHA B.
    const activeOtaManifest = {
      id: '11111111-2222-4333-8444-555555555555',
      extra: {
        expoClient: {
          extra: {
            outpostBuild: {
              gitSha: otaManifestShaB,
              channel: 'dogfood',
              dogfoodOtaEnabled: true,
            },
          },
        },
      },
    };

    const bridge = createNativeOutpostBuildProvenanceBridge();
    const nativeProvenance = bridge.getNativeBuildProvenance();

    expect(activeOtaManifest.extra.expoClient.extra.outpostBuild.gitSha).toBe(otaManifestShaB);
    expect(nativeProvenance.nativeGitSha).toBe(nativeShaA);
    expect(nativeProvenance.nativeGitSha).not.toBe(
      activeOtaManifest.extra.expoClient.extra.outpostBuild.gitSha,
    );
    expect(nativeProvenance.buildChannel).toBe('dogfood');
  });

  it('provides an injectable memory bridge for deterministic downstream unit tests', () => {
    const memory = createMemoryOutpostBuildProvenanceBridge({
      nativeGitSha: '1234567',
      buildChannel: 'release',
    });

    expect(memory.isAvailable()).toBe(true);
    expect(memory.getNativeBuildProvenance()).toEqual({
      nativeGitSha: '1234567',
      buildChannel: 'release',
    });

    memory.setNativeBuildProvenance({ nativeGitSha: 'abcdef0', buildChannel: 'dogfood' });
    expect(memory.getNativeBuildProvenance()).toEqual({
      nativeGitSha: 'abcdef0',
      buildChannel: 'dogfood',
    });
  });
});
