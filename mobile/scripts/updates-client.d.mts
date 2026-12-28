import type {
  BuildSignedOtaBundleOptions,
  OtaPlatform,
  PublishMetadata,
  SignedOtaBundle,
  StagedUploadAsset,
} from './ota-signer.mjs';

export type DeliveryKind = 'ota' | 'native';

export const RETRYABLE_HTTP_STATUSES: readonly number[];
export const DEFAULT_REQUEST_TIMEOUT_MS: number;
export const DEFAULT_PUBLISH_TIMEOUT_MS: number;

export class UpdatesClientError extends Error {
  readonly status: number;
  readonly errorCode: string;
  readonly responseBody: string;

  constructor(
    message: string,
    options?: {
      readonly status?: number;
      readonly errorCode?: string;
      readonly responseBody?: string;
      readonly cause?: unknown;
    },
  );
}

export interface RetryOptions {
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly nowMs?: () => number;
  readonly warn?: (msg: string) => void;
}

export interface UpdatesClientBaseOptions extends RetryOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly allowInsecureHttp?: boolean;
}

export interface PublishMultipartPayload {
  readonly boundary: string;
  readonly contentType: string;
  readonly body: Buffer;
}

export interface PublishUpdateResponse {
  readonly status: string;
  readonly platform: OtaPlatform;
  readonly runtimeVersion: string;
  readonly updateId: string;
  readonly gitSha: string;
  readonly publishSequence: number;
  readonly deduplicated?: boolean;
}

export interface FingerprintRecord {
  readonly platform: OtaPlatform;
  readonly fingerprint: string;
  readonly buildNumber: number;
  readonly nativeGitSha: string;
  readonly uploadedAt: string;
  readonly nativeSequence: number;
}

export interface DeliveryStateRecord {
  readonly platform: OtaPlatform;
  readonly lastDeliveredGitSha: string;
  readonly lastDeliveredKind: DeliveryKind;
  readonly deliverySequence: number;
  readonly runtimeVersion?: string;
  readonly updateId?: string;
  readonly buildNumber?: number;
  readonly updatedAt: string;
}

export interface PutFingerprintResponse extends FingerprintRecord {
  readonly status: string;
  readonly deliveryState: DeliveryStateRecord;
  readonly deduplicated?: boolean;
}

export interface PutDeliveryStateResponse extends DeliveryStateRecord {
  readonly status: string;
  readonly deduplicated?: boolean;
}

export type PlatformRecordMap<T> = {
  readonly ios?: T;
  readonly android?: T;
};

export function normalizeServiceOrigin(rawBaseUrl: string, allowInsecureHttp?: boolean): string;

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs?: number,
  maxDelayMs?: number,
): number | null;

export function buildPublishMultipartPayload(options: {
  readonly metadata: PublishMetadata;
  readonly manifestBytes: Buffer | Uint8Array | string;
  readonly assets: ReadonlyMap<string, StagedUploadAsset> | readonly StagedUploadAsset[];
}): PublishMultipartPayload;

export function publishUpdate(
  options: UpdatesClientBaseOptions & {
    readonly signedBundle: SignedOtaBundle;
    readonly idempotencyKey?: string;
  },
): Promise<PublishUpdateResponse>;

export function publishExportedUpdate(
  options: UpdatesClientBaseOptions &
    BuildSignedOtaBundleOptions & {
      readonly idempotencyKey?: string;
    },
): Promise<PublishUpdateResponse>;

export function getFingerprints(
  options: UpdatesClientBaseOptions,
): Promise<PlatformRecordMap<FingerprintRecord>>;

export function getFingerprint(
  options: UpdatesClientBaseOptions & {
    readonly platform: OtaPlatform;
  },
): Promise<FingerprintRecord | null>;

export function putFingerprint(
  options: UpdatesClientBaseOptions & {
    readonly platform: OtaPlatform;
    readonly fingerprint: string;
    readonly buildNumber: number;
    readonly nativeGitSha: string;
    readonly uploadedAt?: string;
    readonly nativeSequence: number;
    readonly idempotencyKey?: string;
  },
): Promise<PutFingerprintResponse>;

export function getDeliveryStates(
  options: UpdatesClientBaseOptions,
): Promise<PlatformRecordMap<DeliveryStateRecord>>;

export function getDeliveryState(
  options: UpdatesClientBaseOptions & {
    readonly platform: OtaPlatform;
  },
): Promise<DeliveryStateRecord | null>;

export function putDeliveryState(
  options: UpdatesClientBaseOptions & {
    readonly platform: OtaPlatform;
    readonly lastDeliveredGitSha: string;
    readonly lastDeliveredKind: DeliveryKind;
    readonly deliverySequence: number;
    readonly runtimeVersion?: string;
    readonly updateId?: string;
    readonly buildNumber?: number;
    readonly updatedAt?: string;
    readonly idempotencyKey?: string;
  },
): Promise<PutDeliveryStateResponse>;
