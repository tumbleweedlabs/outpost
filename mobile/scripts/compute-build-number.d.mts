export const MAX_BUILD_NUMBER: 2100000000;
export const OUTPOST_BUILD_EPOCH_MS: number;
export const BUILD_NUMBER_BASE: 40000000;

export type BuildChannel = 'dogfood' | 'release';

export const CHANNEL_PARITY: Readonly<Record<BuildChannel, 0 | 1>>;

export interface ComputeBuildNumberOptions {
  readonly nowMs?: number;
  readonly channel?: BuildChannel;
  readonly minBuildNumber?: number | string | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export function parseChannel(raw: string, source?: string): BuildChannel;
export function parseBuildNumber(raw: string | number, source?: string): number;
export function computeBuildNumber(options?: ComputeBuildNumberOptions): number;
