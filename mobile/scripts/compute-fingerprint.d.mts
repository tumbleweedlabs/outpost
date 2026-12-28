import type { FingerprintSource } from '@expo/fingerprint';

export type FingerprintPlatform = 'ios' | 'android';
export type FingerprintProfile = 'dogfood' | 'ambient';

export const DOGFOOD_PROFILE_PLACEHOLDER_SHA: string;

export interface NativeCompatMarker {
  readonly schemaVersion: 1;
  readonly nativeCompatVersion: number;
}

export interface PlatformFingerprintResult {
  readonly platform: FingerprintPlatform;
  readonly profile: FingerprintProfile;
  readonly appVariant: string;
  readonly dogfoodOtaEnabled: boolean;
  readonly hash: string;
  readonly nativeCompatVersion: number;
  readonly sources?: readonly FingerprintSource[];
}

export interface FingerprintsResult {
  readonly profile: FingerprintProfile;
  readonly appVariant: string;
  readonly dogfoodOtaEnabled: boolean;
  readonly nativeCompatVersion: number;
  readonly platforms: {
    readonly ios?: {
      readonly hash: string;
      readonly sources?: readonly FingerprintSource[];
    };
    readonly android?: {
      readonly hash: string;
      readonly sources?: readonly FingerprintSource[];
    };
  };
}

export function loadNativeCompatMarker(mobileRoot?: string): NativeCompatMarker;

/**
 * Computes the shared `@expo/fingerprint` hash for one platform.
 *
 * Note: Temporarily mutates `process.env` when applying `profile`/`env`
 * overrides; do not run concurrent calls with differing `env`/`profile`
 * options in the same Node process (serialize or spawn child processes).
 */
export function computePlatformFingerprint(options: {
  readonly mobileRoot?: string;
  readonly platform: FingerprintPlatform;
  readonly profile?: FingerprintProfile;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly includeSources?: boolean;
  readonly silent?: boolean;
}): Promise<PlatformFingerprintResult>;

/**
 * Computes shared `@expo/fingerprint` hashes for one or both platforms.
 *
 * Note: Temporarily mutates `process.env` when applying `profile`/`env`
 * overrides; do not run concurrent calls with differing `env`/`profile`
 * options in the same Node process (serialize or spawn child processes).
 */
export function computeFingerprints(options?: {
  readonly mobileRoot?: string;
  readonly platform?: 'all' | FingerprintPlatform;
  readonly profile?: FingerprintProfile;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly includeSources?: boolean;
  readonly silent?: boolean;
}): Promise<FingerprintsResult>;
