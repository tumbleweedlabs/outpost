export const RETRYABLE_HTTP_STATUSES: readonly number[];

export interface UploadGooglePlayOptions {
  readonly serviceAccountPath: string;
  readonly packageName: string;
  readonly aabPath: string;
  readonly track: string;
  readonly releaseStatus: string;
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
  readonly track: string;
  readonly releaseStatus: string;
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs?: number,
  maxDelayMs?: number,
): number | null;

export function uploadBundleToGooglePlay(
  options: UploadGooglePlayOptions,
): Promise<UploadGooglePlayResult>;
