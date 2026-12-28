import type { FingerprintSource } from '@expo/fingerprint';

export type FingerprintPlatform = 'ios' | 'android';

export interface NativeCompatMarker {
  readonly schemaVersion: 1;
  readonly nativeCompatVersion: number;
}

export interface PlatformFingerprintResult {
  readonly platform: FingerprintPlatform;
  readonly hash: string;
  readonly nativeCompatVersion: number;
  readonly sources?: readonly FingerprintSource[];
}

export interface FingerprintsResult {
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

export function computePlatformFingerprint(options: {
  readonly mobileRoot?: string;
  readonly platform: FingerprintPlatform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly includeSources?: boolean;
  readonly silent?: boolean;
}): Promise<PlatformFingerprintResult>;

export function computeFingerprints(options?: {
  readonly mobileRoot?: string;
  readonly platform?: 'all' | FingerprintPlatform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly includeSources?: boolean;
  readonly silent?: boolean;
}): Promise<FingerprintsResult>;
