export type AppStoreConnectPlatform = 'IOS' | 'MAC_OS' | 'TV_OS' | 'VISION_OS';

export const VALID_ASC_PLATFORMS: readonly AppStoreConnectPlatform[];
export const DEFAULT_ASC_API_BASE_URL: string;
export const DEFAULT_ASC_JWT_LIFETIME_SEC: number;
export const RETRYABLE_HTTP_STATUSES: readonly number[];

export interface CreateAscJwtOptions {
  readonly keyPem: string;
  readonly keyId: string;
  readonly issuerId: string;
  readonly nowSec?: number;
  readonly lifetimeSec?: number;
}

export interface AscFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: {
    get(name: string): string | null;
  };
  text(): Promise<string>;
}

export interface AscFetchInit {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

export type AscFetch = (url: string, init?: AscFetchInit) => Promise<AscFetchResponse>;

export interface AssignTestFlightGroupOptions {
  readonly keyPath?: string;
  readonly keyPem?: string;
  readonly keyId: string;
  readonly issuerId: string;
  readonly bundleId: string;
  readonly platform?: AppStoreConnectPlatform;
  readonly marketingVersion: string;
  readonly buildNumber: string | number;
  readonly groupName: string;
  readonly apiBaseUrl?: string;
  readonly pollIntervalMs?: number;
  readonly maxWaitMs?: number;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly resolveExportCompliance?: boolean;
  readonly verifyAttempts?: number;
  readonly fetchImpl?: AscFetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly nowMs?: () => number;
  readonly log?: (msg: string) => void;
  readonly warn?: (msg: string) => void;
}

export interface AssignTestFlightGroupResult {
  readonly appId: string;
  readonly bundleId: string;
  readonly platform: AppStoreConnectPlatform;
  readonly marketingVersion: string;
  readonly buildNumber: string;
  readonly buildId: string;
  readonly groupId: string;
  readonly groupName: string;
  readonly alreadyAssigned: boolean;
  readonly verified: true;
  readonly patchedExportCompliance: boolean;
}

export function createAppStoreConnectJwt(options: CreateAscJwtOptions): string;

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs?: number,
  maxDelayMs?: number,
): number | null;

export function assignBuildToTestFlightGroup(
  options: AssignTestFlightGroupOptions,
): Promise<AssignTestFlightGroupResult>;
