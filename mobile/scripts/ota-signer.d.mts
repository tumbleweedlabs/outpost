export type OtaPlatform = 'ios' | 'android';

export const DEFAULT_KEY_ID: 'main';
export const SIGNATURE_ALGORITHM: 'rsa-v1_5-sha256';
export const EXPO_PROTOCOL_VERSION: '1';
export const EXPO_SFV_VERSION: '0';

export interface AssetDigests {
  readonly sha256Hex: string;
  readonly base64UrlSha256: string;
  readonly md5Hex: string;
}

export interface ParsedExpoSignature {
  readonly signatureBase64: string;
  readonly signatureBytes: Buffer;
  readonly keyId: string;
  readonly alg: string;
}

export interface SignedManifestResult {
  readonly signatureBase64: string;
  readonly signatureHeader: string;
}

export interface VerifyManifestSignatureResult {
  readonly valid: boolean;
  readonly keyId: string;
  readonly alg: string;
  readonly signatureBase64: string;
}

export interface ManifestAsset {
  readonly hash: string;
  readonly key: string;
  readonly contentType: string;
  readonly fileExtension: string;
  readonly url: string;
}

export interface OutpostBuildExtra {
  readonly gitSha: string;
  readonly platform: OtaPlatform;
  readonly publishSequence: number;
  readonly [key: string]: unknown;
}

export interface ProtocolV1Manifest {
  readonly id: string;
  readonly createdAt: string;
  readonly runtimeVersion: string;
  readonly launchAsset: ManifestAsset;
  readonly assets: readonly ManifestAsset[];
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly extra: {
    readonly expoClient: {
      readonly extra: {
        readonly outpostBuild: OutpostBuildExtra;
        readonly [key: string]: unknown;
      };
      readonly [key: string]: unknown;
    };
  };
}

export interface StagedUploadAsset {
  readonly sha256Hex: string;
  readonly base64UrlHash: string;
  readonly md5Hex: string;
  readonly contentType: string;
  readonly filePath: string;
  readonly bytes: Buffer;
  readonly size: number;
}

export interface ExportedAssetInfo extends StagedUploadAsset {
  readonly relativePath: string;
  readonly fileExtension: string;
}

export interface ExportMetadataResult {
  readonly exportDir: string;
  readonly platform: OtaPlatform;
  readonly launchAsset: ExportedAssetInfo;
  readonly assets: readonly ExportedAssetInfo[];
}

export interface BuildProtocolV1ManifestOptions {
  readonly exportDir: string;
  readonly platform: OtaPlatform;
  readonly runtimeVersion: string;
  readonly baseUrl: string;
  readonly gitSha: string;
  readonly publishSequence: number;
  readonly updateId?: string;
  readonly createdAt?: string;
  readonly expoClient?: Readonly<Record<string, unknown>>;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly allowInsecureHttp?: boolean;
}

export interface BuiltProtocolV1Manifest {
  readonly manifest: ProtocolV1Manifest;
  readonly manifestBytes: Buffer;
  readonly assetsBySha256: ReadonlyMap<string, StagedUploadAsset>;
}

export interface PublishMetadata {
  readonly platform: OtaPlatform;
  readonly runtimeVersion: string;
  readonly updateId: string;
  readonly gitSha: string;
  readonly publishSequence: number;
  readonly signature: string;
}

export interface BuildSignedOtaBundleOptions extends BuildProtocolV1ManifestOptions {
  readonly privateKeyPem: string | Buffer;
  readonly certificatePem?: string | Buffer;
  readonly keyId?: string;
  readonly nowMs?: number;
}

export interface SignedOtaBundle extends BuiltProtocolV1Manifest {
  readonly signatureBase64: string;
  readonly signatureHeader: string;
  readonly publishMetadata: PublishMetadata;
}

export function isValidPlatform(value: unknown): value is OtaPlatform;
export function isValidSha256Hex(value: unknown): value is string;
export function isValidGitSha(value: unknown): value is string;
export function isValidUuid(value: unknown): value is string;
export function isValidIdempotencyKey(value: unknown): value is string;
export function isValidRfc3339Timestamp(value: unknown): value is string;
export function isValidRuntimeVersion(value: unknown): value is string;

export function deriveDeterministicUpdateId(options: {
  readonly platform: OtaPlatform;
  readonly runtimeVersion: string;
  readonly gitSha: string;
  readonly publishSequence: number;
}): string;

export function inferAssetContentType(ext: string): string;
export function computeAssetDigests(buffer: Buffer | Uint8Array | string): AssetDigests;

export function formatExpoSignatureHeader(options: {
  readonly signatureBase64: string;
  readonly keyId?: string;
  readonly alg?: string;
}): string;

export function parseExpoSignatureHeader(rawHeader: string): ParsedExpoSignature;

export function signManifestBytes(options: {
  readonly manifestBytes: Buffer | Uint8Array | string;
  readonly privateKeyPem: string | Buffer;
  readonly keyId?: string;
  readonly alg?: string;
}): SignedManifestResult;

export function verifyManifestSignature(options: {
  readonly manifestBytes: Buffer | Uint8Array | string;
  readonly signatureHeader: string;
  readonly certificatePem: string | Buffer;
  readonly expectedKeyId?: string;
  readonly nowMs?: number;
}): VerifyManifestSignatureResult;

export function loadExportMetadata(options: {
  readonly exportDir: string;
  readonly platform: OtaPlatform;
}): ExportMetadataResult;

export function buildProtocolV1Manifest(
  options: BuildProtocolV1ManifestOptions,
): BuiltProtocolV1Manifest;

export function buildSignedOtaBundle(options: BuildSignedOtaBundleOptions): SignedOtaBundle;
