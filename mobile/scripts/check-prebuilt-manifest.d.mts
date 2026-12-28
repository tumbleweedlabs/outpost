import type { ResolvedOutpostIdentity } from '../plugins';

export const EXPECTED_ANDROID_FOREGROUND_SERVICES: Readonly<Record<string, string>>;
export const ALLOWED_ANDROID_FOREGROUND_SERVICE_PERMISSIONS: readonly string[];
export const ANDROID_SHARE_ACTIVITY_NAME: string;
export const ANDROID_SHARE_INTENT_ACTIONS: readonly string[];
export const ANDROID_SHARE_REQUIRED_MIME_TYPES: readonly string[];
export const ANDROID_DOCUMENTS_PROVIDER_NAME: string;
export const ANDROID_DOCUMENTS_PROVIDER_PERMISSION: string;
export const ANDROID_DOCUMENTS_PROVIDER_ACTION: string;

export interface ExtractedRuntimeVersionResult {
  readonly runtimeVersion: string | null;
  readonly source: 'plist' | 'manifest' | 'strings' | 'fingerprint-file' | null;
  readonly errors: readonly string[];
}

export interface NativeOtaValidationOptions {
  readonly dogfoodOtaEnabled?: boolean;
  readonly allowTestOtaConfig?: boolean;
  readonly expectedUpdatesUrl?: string;
  readonly expectedCertificatePem?: string;
  readonly expectedGitSha?: string;
  readonly expectedRuntimeVersion?: string;
  readonly mobileRoot?: string;
}

export function parsePlistXml(xml: string): unknown;

export function parseAndroidStringsXml(xml: string): Record<string, string>;

export function validateAndroidStringsXml(
  xml: string,
  options?: {
    readonly variant?: 'production' | 'development';
    readonly dogfoodOtaEnabled?: boolean;
    readonly expectedGitSha?: string;
    readonly expectedRuntimeVersion?: string;
  },
): string[];

export function extractAndroidRuntimeVersion(options?: {
  readonly manifestXml?: string;
  readonly stringsXml?: string;
  readonly fingerprintFileContents?: string;
}): ExtractedRuntimeVersionResult;

export function extractIosArchivedRuntimeVersion(options?: {
  readonly appBundlePath?: string;
  readonly expoPlistPath?: string;
  readonly fingerprintFilePath?: string;
}): ExtractedRuntimeVersionResult;

export function validateIosExpoPlistXml(
  xml: string,
  options?: NativeOtaValidationOptions & {
    readonly variant?: 'production' | 'development';
    readonly resolvedFingerprintFromFile?: string;
    readonly isArchive?: boolean;
  },
): string[];

export function validateAndroidShareModuleManifestXml(
  xml: string,
  options?: {
    readonly variant?: 'production' | 'development';
  },
): string[];

export function validateAndroidDocumentsProviderModuleManifestXml(
  xml: string,
  options?: {
    readonly variant?: 'production' | 'development';
  },
): string[];

export function validatePrebuiltAndroidManifestXml(
  xml: string,
  options?: NativeOtaValidationOptions & {
    readonly variant?: 'production' | 'development';
    readonly isMergedManifest?: boolean;
    readonly applicationId?: string;
    readonly stringsXml?: string;
    readonly fingerprintFileContents?: string;
  },
): string[];

export function validatePrebuiltAndroidDir(
  options: NativeOtaValidationOptions & {
    readonly androidDir: string;
    readonly identity: ResolvedOutpostIdentity;
    readonly requireGoogleServices?: boolean;
    readonly mergedManifestPath?: string;
    readonly stringsXmlPath?: string;
    readonly fingerprintFilePath?: string;
    readonly shareModuleManifestPath?: string;
    readonly documentsProviderModuleManifestPath?: string;
  },
): string[];

export interface PrebuiltIosExtensionXml {
  readonly infoPlistXml: string;
  readonly entitlementsXml: string;
}

export function validatePrebuiltIosPlistAndEntitlements(
  options: NativeOtaValidationOptions & {
    readonly mainInfoPlistXml: string;
    readonly mainEntitlementsXml: string;
    readonly expoPlistXml?: string;
    readonly nseInfoPlistXml?: string;
    readonly nseEntitlementsXml?: string;
    readonly extensions?: Readonly<Record<string, PrebuiltIosExtensionXml>>;
    readonly identity: ResolvedOutpostIdentity;
    readonly requireTeamId?: boolean;
    readonly expectNotificationFiltering?: boolean;
    readonly expectMailClient?: boolean;
    readonly pbxprojContents?: string;
    readonly resolvedFingerprintFromFile?: string;
  },
): string[];

export function validatePrebuiltIosDir(
  options: NativeOtaValidationOptions & {
    readonly iosDir: string;
    readonly identity: ResolvedOutpostIdentity;
    readonly requireTeamId?: boolean;
    readonly expectNotificationFiltering?: boolean;
    readonly expectMailClient?: boolean;
    readonly fingerprintFilePath?: string;
  },
): string[];

export function validateEmbeddedAppConfig(
  rawOrParsed: unknown,
  options: {
    readonly identity: ResolvedOutpostIdentity;
    readonly platform?: 'all' | 'ios' | 'android';
    readonly hostAppId?: string;
    readonly hostIdentityVariant?: string;
    readonly dogfoodOtaEnabled?: boolean;
    readonly allowTestOtaConfig?: boolean;
    readonly expectedUpdatesUrl?: string;
    readonly expectedGitSha?: string;
  },
): string[];

export function validateEmbeddedAppConfigFile(options: {
  readonly embeddedConfigPath: string;
  readonly identity: ResolvedOutpostIdentity;
  readonly platform?: 'all' | 'ios' | 'android';
  readonly hostAppId?: string;
  readonly hostIdentityVariant?: string;
  readonly dogfoodOtaEnabled?: boolean;
  readonly allowTestOtaConfig?: boolean;
  readonly expectedUpdatesUrl?: string;
  readonly expectedGitSha?: string;
}): string[];

export function validateIosArchivedAppBundle(
  options: NativeOtaValidationOptions & {
    readonly appBundlePath: string;
    readonly identity: ResolvedOutpostIdentity;
    readonly hostAppId?: string;
    readonly hostIdentityVariant?: string;
  },
): string[];

export function validateAndroidAabEmbeddedConfigEntries(options: {
  readonly entries: readonly string[];
  readonly embeddedConfigPath?: string;
  readonly fingerprintFilePath?: string;
  readonly identity: ResolvedOutpostIdentity;
  readonly hostAppId?: string;
  readonly dogfoodOtaEnabled?: boolean;
  readonly allowTestOtaConfig?: boolean;
  readonly expectedUpdatesUrl?: string;
  readonly expectedGitSha?: string;
  readonly expectedRuntimeVersion?: string;
}): string[];

export function validateAndroidAabArchive(options: {
  readonly aabPath: string;
  readonly identity: ResolvedOutpostIdentity;
  readonly hostAppId?: string;
  readonly dogfoodOtaEnabled?: boolean;
  readonly allowTestOtaConfig?: boolean;
  readonly expectedUpdatesUrl?: string;
  readonly expectedGitSha?: string;
  readonly expectedRuntimeVersion?: string;
}): string[];

export function checkPrebuiltManifests(
  options?: NativeOtaValidationOptions & {
    readonly mobileRoot?: string;
    readonly iosDir?: string;
    readonly androidDir?: string;
    readonly mergedManifestPath?: string;
    readonly stringsXmlPath?: string;
    readonly expoPlistPath?: string;
    readonly fingerprintFilePath?: string;
    readonly embeddedConfigPath?: string;
    readonly iosAppBundlePath?: string;
    readonly aabPath?: string;
    readonly hostAppId?: string;
    readonly hostIdentityVariant?: string;
    readonly platform?: 'all' | 'ios' | 'android';
    readonly variant?: 'production' | 'development';
    readonly requireTeamId?: boolean;
    readonly requireGoogleServices?: boolean;
    readonly expectNotificationFiltering?: boolean;
    readonly expectMailClient?: boolean;
    readonly expectedCertPath?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): {
  readonly ok: boolean;
  readonly errors: readonly string[];
};
