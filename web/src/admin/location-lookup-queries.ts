import { useQuery, type QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';

export type LocationLookupSettingsView = components['schemas']['LocationLookupSettingsView'];
export type LocationLookupPatch = components['schemas']['LocationLookupPatch'];
export type LocationLookupProvider = LocationLookupSettingsView['provider'];
export type LocationLookupFieldName = keyof LocationLookupSettingsView['sources'];
export type LocationLookupTestRequest = components['schemas']['LocationLookupTestRequest'];
export type LocationLookupTestResult = components['schemas']['LocationLookupTestResult'];

export const adminLocationLookupEndpoint = '/api/v1/admin/settings/location-lookup' as const;
export const adminLocationLookupTestEndpoint = '/api/v1/admin/settings/location-lookup/test' as const;

export const LOCATION_LOOKUP_PROVIDERS: readonly {
  value: LocationLookupProvider;
  label: string;
}[] = [
  { value: 'photon_public', label: 'Photon (Public)' },
  { value: 'photon_self_hosted', label: 'Photon (Self-hosted URL)' },
  { value: 'google_places', label: 'Google Places (New)' },
  { value: 'mapbox', label: 'Mapbox Search Box' },
];

export function providerLabel(provider: LocationLookupProvider): string {
  return LOCATION_LOOKUP_PROVIDERS.find((item) => item.value === provider)?.label ?? provider;
}

export function providerRequiresAPIKey(provider: LocationLookupProvider): boolean {
  return provider === 'google_places' || provider === 'mapbox';
}

export interface LocationLookupDraft {
  enabled: boolean;
  provider: LocationLookupProvider;
  selfHostedURL: string;
  apiKey: string;
  clearAPIKey: boolean;
}

export function createLocationLookupDraft(settings: LocationLookupSettingsView): LocationLookupDraft {
  return {
    enabled: settings.enabled,
    provider: settings.provider,
    selfHostedURL: settings.self_hosted_url,
    apiKey: '',
    clearAPIKey: false,
  };
}

export function locationLookupSignature(settings: LocationLookupSettingsView): string {
  return JSON.stringify([
    settings.enabled,
    settings.provider,
    settings.self_hosted_url,
    settings.api_key_set,
    settings.managed_fields,
    settings.sources,
  ]);
}

export function isLocationFieldLocked(
  settings: LocationLookupSettingsView,
  field: LocationLookupFieldName,
): boolean {
  const meta = settings.sources[field];
  return Boolean(meta?.locked || meta?.managed_by_config || settings.managed_fields?.includes(field));
}

/**
 * Reports whether the API key cannot be edited in the Admin UI — either because
 * `location_lookup.api_key` itself is set via env/`outpost.toml`, or because
 * `location_lookup.provider` is set via env/`outpost.toml` (the backend ignores
 * DB-stored keys whenever provider is config-managed).
 */
export function isLocationAPIKeyManaged(settings: LocationLookupSettingsView): boolean {
  return (
    isLocationFieldLocked(settings, 'api_key')
    || (isLocationFieldLocked(settings, 'provider') && providerRequiresAPIKey(settings.provider))
  );
}

export function hasSavedKeyForDraftProvider(
  settings: LocationLookupSettingsView,
  draft: LocationLookupDraft,
): boolean {
  return settings.api_key_set && settings.provider === draft.provider && providerRequiresAPIKey(draft.provider);
}

export function isSwitchingKeyProviderWithSavedKey(
  settings: LocationLookupSettingsView,
  draft: LocationLookupDraft,
): boolean {
  return (
    settings.api_key_set
    && providerRequiresAPIKey(settings.provider)
    && providerRequiresAPIKey(draft.provider)
    && settings.provider !== draft.provider
  );
}

export function hasLocationLookupChanges(
  settings: LocationLookupSettingsView,
  draft: LocationLookupDraft,
): boolean {
  if (!isLocationFieldLocked(settings, 'enabled') && draft.enabled !== settings.enabled) return true;
  if (!isLocationFieldLocked(settings, 'provider') && draft.provider !== settings.provider) return true;
  if (
    draft.provider === 'photon_self_hosted'
    && !isLocationFieldLocked(settings, 'self_hosted_url')
    && draft.selfHostedURL.trim() !== settings.self_hosted_url.trim()
  ) {
    return true;
  }
  if (
    providerRequiresAPIKey(draft.provider)
    && !isLocationAPIKeyManaged(settings)
    && (draft.apiKey.trim() !== '' || draft.clearAPIKey)
  ) {
    return true;
  }
  return false;
}

export function validateLocationLookupDraft(
  settings: LocationLookupSettingsView,
  draft: LocationLookupDraft,
): string | null {
  const hasEffectiveKey =
    draft.apiKey.trim() !== '' || (hasSavedKeyForDraftProvider(settings, draft) && !draft.clearAPIKey);

  if (draft.enabled) {
    if (
      draft.provider === 'photon_self_hosted'
      && !isLocationFieldLocked(settings, 'self_hosted_url')
      && !draft.selfHostedURL.trim()
    ) {
      return 'Enter a self-hosted Photon URL before enabling outside location lookup.';
    }
    if (providerRequiresAPIKey(draft.provider) && !isLocationAPIKeyManaged(settings) && !hasEffectiveKey) {
      return draft.provider === 'mapbox'
        ? 'Enter a Mapbox access token before enabling outside location lookup.'
        : 'Enter a Google Places API key before enabling outside location lookup.';
    }
  }

  if (isSwitchingKeyProviderWithSavedKey(settings, draft)) {
    if (isLocationAPIKeyManaged(settings)) {
      return 'Cannot switch between Google Places and Mapbox while the API key is managed by config.';
    }
    if (draft.apiKey.trim() === '' && !draft.clearAPIKey) {
      return draft.provider === 'mapbox'
        ? 'Enter a Mapbox access token or check Clear saved key when switching providers.'
        : 'Enter a Google Places API key or check Clear saved key when switching providers.';
    }
  }

  return null;
}

export function getLocationLookupTestDisabledReason(
  settings: LocationLookupSettingsView,
  draft: LocationLookupDraft,
  externalLookupsEnabled: boolean,
): string | null {
  if (!externalLookupsEnabled) {
    return 'Optional external lookups are turned off above. Turn them on before testing outside location lookup.';
  }
  if (draft.provider === 'photon_self_hosted' && !draft.selfHostedURL.trim()) {
    return 'Enter a self-hosted Photon URL before testing.';
  }
  if (providerRequiresAPIKey(draft.provider)) {
    const hasUsableKey =
      draft.apiKey.trim() !== '' || (hasSavedKeyForDraftProvider(settings, draft) && !draft.clearAPIKey);
    if (!hasUsableKey) {
      return draft.provider === 'mapbox'
        ? 'Enter a Mapbox access token before testing.'
        : 'Enter a Google Places API key before testing.';
    }
  }
  return null;
}

export function buildLocationLookupPatch(
  settings: LocationLookupSettingsView,
  draft: LocationLookupDraft,
): LocationLookupPatch {
  const patch: LocationLookupPatch = {};
  if (!isLocationFieldLocked(settings, 'enabled') && draft.enabled !== settings.enabled) {
    patch.enabled = draft.enabled;
  }
  if (!isLocationFieldLocked(settings, 'provider') && draft.provider !== settings.provider) {
    patch.provider = draft.provider;
  }
  if (
    draft.provider === 'photon_self_hosted'
    && !isLocationFieldLocked(settings, 'self_hosted_url')
    && draft.selfHostedURL.trim() !== settings.self_hosted_url.trim()
  ) {
    patch.self_hosted_url = draft.selfHostedURL.trim();
  }
  if (providerRequiresAPIKey(draft.provider) && !isLocationAPIKeyManaged(settings)) {
    const trimmedKey = draft.apiKey.trim();
    if (draft.clearAPIKey) {
      patch.clear_api_key = true;
    } else if (trimmedKey !== '') {
      patch.api_key = trimmedKey;
    }
  }
  return patch;
}

export function buildLocationLookupTestRequest(
  _settings: LocationLookupSettingsView,
  draft: LocationLookupDraft,
): LocationLookupTestRequest {
  const req: LocationLookupTestRequest = {
    provider: draft.provider,
  };
  if (draft.provider === 'photon_self_hosted' && draft.selfHostedURL.trim() !== '') {
    req.self_hosted_url = draft.selfHostedURL.trim();
  }
  if (providerRequiresAPIKey(draft.provider)) {
    const trimmedKey = draft.apiKey.trim();
    if (draft.clearAPIKey) {
      req.clear_api_key = true;
    } else if (trimmedKey !== '') {
      req.api_key = trimmedKey;
    }
  }
  return req;
}

export function adminLocationLookupKey(userID: string) {
  return ['admin', 'location-lookup', userID] as const;
}

export function useAdminLocationLookup(userID: string, enabled = true) {
  return useQuery({
    queryKey: adminLocationLookupKey(userID),
    enabled: enabled && Boolean(userID),
    queryFn: async ({ signal }) => requireData(await apiClient.GET(adminLocationLookupEndpoint, { signal })),
  });
}

type StepUpRunner = (action: () => Promise<void>) => Promise<void>;

export async function saveLocationLookupWithStepUp({
  queryClient,
  userID,
  stepUp,
  patch,
  sendPatch,
}: {
  queryClient: QueryClient;
  userID?: string;
  stepUp: StepUpRunner;
  patch: LocationLookupPatch;
  sendPatch?: (body: LocationLookupPatch) => Promise<LocationLookupSettingsView>;
}): Promise<LocationLookupSettingsView | undefined> {
  const executePatch =
    sendPatch
    ?? (async (body: LocationLookupPatch) =>
      requireData(await apiClient.PATCH(adminLocationLookupEndpoint, { body })));

  let saved: LocationLookupSettingsView | undefined;
  await stepUp(async () => {
    saved = await executePatch(patch);
  });
  if (!saved) return undefined;

  if (userID) {
    const key = adminLocationLookupKey(userID);
    await queryClient.cancelQueries({ queryKey: key });
    queryClient.setQueryData(key, saved);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['admin', 'general', userID] }),
      queryClient.invalidateQueries({ queryKey: ['capabilities'] }),
    ]);
  }
  return saved;
}

export async function runLocationLookupTestWithStepUp({
  stepUp,
  request,
  sendTest,
}: {
  stepUp: StepUpRunner;
  request: LocationLookupTestRequest;
  sendTest?: (body: LocationLookupTestRequest) => Promise<LocationLookupTestResult>;
}): Promise<LocationLookupTestResult | undefined> {
  const executeTest =
    sendTest
    ?? (async (body: LocationLookupTestRequest) =>
      requireData(await apiClient.POST(adminLocationLookupTestEndpoint, { body })));

  let result: LocationLookupTestResult | undefined;
  await stepUp(async () => {
    result = await executeTest(request);
  });
  return result;
}

/**
 * Updates the cached outside location lookup query immediately after
 * `disable_optional_external_calls` succeeds and schedules a refetch so UI and
 * backend stay in sync without flicker.
 */
export async function syncLocationLookupDisabled(queryClient: QueryClient, userID: string) {
  const key = adminLocationLookupKey(userID);
  await queryClient.cancelQueries({ queryKey: key });
  queryClient.setQueryData<LocationLookupSettingsView>(key, (current) =>
    current ? { ...current, enabled: false } : current,
  );
  await queryClient.invalidateQueries({ queryKey: key });
}
