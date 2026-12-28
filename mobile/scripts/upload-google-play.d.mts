export const RETRYABLE_HTTP_STATUSES: readonly number[];
export const PLAY_UPLOAD_CHANNELS: readonly ['dogfood', 'release'];
export const DOGFOOD_PLAY_TRACK: 'internal';
export const FORBIDDEN_RELEASE_PLAY_TRACKS: readonly ['internal', 'production', 'beta'];
export const PLAY_RELEASE_STATUSES: readonly ['completed', 'draft'];

export type PlayUploadChannel = 'dogfood' | 'release';
export type PlayReleaseStatus = 'completed' | 'draft';

export interface ValidateGooglePlayChannelTrackOptions {
  readonly channel: PlayUploadChannel;
  readonly track: string;
  readonly allowedReleaseTracks?: readonly string[];
}

export interface ValidatedGooglePlayChannelTrack {
  readonly channel: PlayUploadChannel;
  readonly track: string;
}

export interface UploadGooglePlayOptions {
  readonly serviceAccountPath: string;
  readonly packageName: string;
  readonly aabPath: string;
  readonly channel: PlayUploadChannel;
  readonly track: string;
  readonly allowedReleaseTracks?: readonly string[];
  readonly releaseStatus: PlayReleaseStatus | string;
  readonly appVersion: string;
  readonly expectedVersionCode: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly nowMs?: () => number;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly log?: (msg: string) => void;
  readonly warn?: (msg: string) => void;
}

export interface UploadGooglePlayResult {
  readonly editId: string;
  readonly packageName: string;
  readonly appVersion: string;
  readonly versionCode: string;
  readonly channel: PlayUploadChannel;
  readonly track: string;
  readonly releaseStatus: PlayReleaseStatus;
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs?: number,
  maxDelayMs?: number,
): number | null;

export function validateGooglePlayReleaseStatus(
  releaseStatus: string,
): PlayReleaseStatus;

export function validateGooglePlayChannelTrack(
  options: ValidateGooglePlayChannelTrackOptions,
): ValidatedGooglePlayChannelTrack;

export function uploadBundleToGooglePlay(
  options: UploadGooglePlayOptions,
): Promise<UploadGooglePlayResult>;
