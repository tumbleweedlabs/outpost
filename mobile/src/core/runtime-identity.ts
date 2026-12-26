import * as Application from 'expo-application';
import Constants from 'expo-constants';
import { Platform } from 'react-native';

import identityManifest from '../../identity.manifest.json';
import type { OutpostRuntimeIdentity } from './contracts';

export type RuntimeIdentityVariant = 'production' | 'development';

export type RuntimeIdentitySource =
  | 'native_manifest'
  | 'native_custom'
  | 'embedded_config'
  | 'unavailable';

export interface RuntimeOAuthIdentity {
  readonly variant: RuntimeIdentityVariant;
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly scheme: string;
  readonly redirectUri: string;
}

export interface ResolvedRuntimeIdentity {
  readonly source: RuntimeIdentitySource;
  /**
   * Canonical variant resolved from a recognized native binary ID or embedded
   * Expo config. Strictly `null` for unrecognized non-empty native IDs (so
   * custom/re-signed binaries never unlock Dev Diagnostics) and when unavailable.
   */
  readonly variant: RuntimeIdentityVariant | null;
  /** Real platform app ID (`CFBundleIdentifier` on iOS, `applicationId` on Android), or `null`. */
  readonly appId: string | null;
  /** iOS App Group identifier, or `null` if unavailable. */
  readonly iosAppGroup: string | null;
  /** OAuth client/scheme/redirect identity, or `null` if unavailable. */
  readonly oauth: RuntimeOAuthIdentity | null;
  /** True strictly when this binary is a recognized development build. */
  readonly isKnownDevelopmentBuild: boolean;
}

export interface ResolveRuntimeIdentityOptions {
  readonly nativeApplicationId?: string | null;
  readonly platform?: string;
  readonly embeddedIdentity?: OutpostRuntimeIdentity | null;
}

const MANIFEST_VARIANTS: readonly RuntimeIdentityVariant[] = ['production', 'development'];

function normalizeNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function matchManifestVariant(
  nativeAppId: string,
  platform: string,
): RuntimeIdentityVariant | null {
  for (const variant of MANIFEST_VARIANTS) {
    const entry = identityManifest.variants[variant];
    if (platform === 'android' && entry.android.applicationId === nativeAppId) {
      return variant;
    }
    if (platform === 'ios' && entry.ios.bundleIdentifier === nativeAppId) {
      return variant;
    }
  }
  return null;
}

function extractEmbeddedOAuth(
  embedded: OutpostRuntimeIdentity | null | undefined,
  variantOverride?: RuntimeIdentityVariant,
): RuntimeOAuthIdentity | null {
  const oauth = embedded?.oauth;
  if (
    !oauth ||
    !normalizeNonEmpty(oauth.clientId) ||
    !normalizeNonEmpty(oauth.scheme) ||
    !normalizeNonEmpty(oauth.redirectUri) ||
    !Array.isArray(oauth.scopes)
  ) {
    return null;
  }
  const embeddedVariant: RuntimeIdentityVariant =
    embedded?.variant === 'production' || embedded?.variant === 'development'
      ? embedded.variant
      : 'production';
  return {
    variant: variantOverride ?? embeddedVariant,
    clientId: oauth.clientId.trim(),
    scopes: [...oauth.scopes],
    scheme: oauth.scheme.trim(),
    redirectUri: oauth.redirectUri.trim(),
  };
}

/**
 * Resolves the active mobile runtime identity using a native-first contract:
 * 1. If the binary's native `Application.applicationId` matches a known
 *    platform variant in `mobile/identity.manifest.json`, that manifest entry
 *    wins over any contradictory embedded `Constants.expoConfig`.
 * 2. If `Application.applicationId` is non-empty but unrecognized (e.g. a
 *    re-signed or custom fork binary), the native ID is preserved verbatim as
 *    push `appId`, non-ID fields (`iosAppGroup`, `oauth`) come from embedded
 *    config, `variant` stays `null` (so Dev Diagnostics remains strictly off),
 *    and `'com.tumbleweedlabs.outpost'` is never substituted.
 * 3. If `Application.applicationId` is null/empty (Node/Jest/web), falls back
 *    to `Constants.expoConfig?.extra?.outpostIdentity` without substituting
 *    hardcoded production literals.
 */
export function resolveRuntimeIdentity(
  options: ResolveRuntimeIdentityOptions = {},
): ResolvedRuntimeIdentity {
  const platform = options.platform ?? Platform.OS;
  const nativeAppId = normalizeNonEmpty(
    options.nativeApplicationId !== undefined
      ? options.nativeApplicationId
      : Application.applicationId,
  );
  const embedded =
    options.embeddedIdentity !== undefined
      ? options.embeddedIdentity
      : (Constants.expoConfig?.extra?.outpostIdentity as OutpostRuntimeIdentity | undefined);

  if (nativeAppId !== null) {
    const matchedVariant = matchManifestVariant(nativeAppId, platform);
    if (matchedVariant !== null) {
      const variantConfig = identityManifest.variants[matchedVariant];
      return {
        source: 'native_manifest',
        variant: matchedVariant,
        appId: nativeAppId,
        iosAppGroup: variantConfig.ios.appGroup,
        oauth: {
          variant: matchedVariant,
          clientId: identityManifest.oauth.clientId,
          scopes: [...identityManifest.oauth.scopes],
          scheme: variantConfig.oauth.scheme,
          redirectUri: variantConfig.oauth.redirectUri,
        },
        isKnownDevelopmentBuild: matchedVariant === 'development',
      };
    }

    return {
      source: 'native_custom',
      variant: null,
      appId: nativeAppId,
      iosAppGroup: normalizeNonEmpty(embedded?.ios?.appGroup),
      oauth: extractEmbeddedOAuth(embedded, 'production'),
      isKnownDevelopmentBuild: false,
    };
  }

  if (embedded) {
    const embeddedVariant: RuntimeIdentityVariant | null =
      embedded.variant === 'production' || embedded.variant === 'development'
        ? embedded.variant
        : null;
    const embeddedAppId = normalizeNonEmpty(
      platform === 'android' ? embedded.android?.applicationId : embedded.ios?.bundleIdentifier,
    );
    return {
      source: 'embedded_config',
      variant: embeddedVariant,
      appId: embeddedAppId,
      iosAppGroup: normalizeNonEmpty(embedded.ios?.appGroup),
      oauth: extractEmbeddedOAuth(embedded),
      isKnownDevelopmentBuild: embeddedVariant === 'development',
    };
  }

  return {
    source: 'unavailable',
    variant: null,
    appId: null,
    iosAppGroup: null,
    oauth: null,
    isKnownDevelopmentBuild: false,
  };
}

export function getRuntimeAppId(options?: ResolveRuntimeIdentityOptions): string | null {
  return resolveRuntimeIdentity(options).appId;
}

export function getRuntimeIosAppGroup(
  options?: ResolveRuntimeIdentityOptions,
): string | undefined {
  return resolveRuntimeIdentity(options).iosAppGroup ?? undefined;
}

export function getRuntimeIdentityVariant(
  options?: ResolveRuntimeIdentityOptions,
): RuntimeIdentityVariant | null {
  return resolveRuntimeIdentity(options).variant;
}
