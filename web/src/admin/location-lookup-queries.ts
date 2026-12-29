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
export const adminLocationLookupTestEndpoint =
  '/api/v1/admin/settings/location-lookup/test' as const;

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

export interface LocationLookupValidationError {
  field: 'self_hosted_url' | 'api_key' | 'provider';
  message: string;
}

export function createLocationLookupDraft(
  settings: LocationLookupSettingsView,
): LocationLookupDraft {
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
  return Boolean(
    meta?.locked || meta?.managed_by_config || settings.managed_fields?.includes(field),
  );
}

/**
 * Reports whether the API key cannot be edited in the Admin UI — either because
 * `location_lookup.api_key` itself is set via env/`outpost.toml`, or because
 * `location_lookup.provider` is set via env/`outpost.toml` (the backend ignores
 * DB-stored keys whenever provider is config-managed).
 */
export function isLocationAPIKeyManaged(settings: LocationLookupSettingsView): boolean {
  return (
    isLocationFieldLocked(settings, 'api_key') ||
    (isLocationFieldLocked(settings, 'provider') && providerRequiresAPIKey(settings.provider))
  );
}

export function hasSavedKeyForDraftProvider(
  settings: LocationLookupSettingsView,
  draft: LocationLookupDraft,
): boolean {
  return (
    settings.api_key_set &&
    settings.provider === draft.provider &&
    providerRequiresAPIKey(draft.provider)
  );
}

export function isSwitchingKeyProviderWithSavedKey(
  settings: LocationLookupSettingsView,
  draft: LocationLookupDraft,
): boolean {
  return (
    settings.api_key_set &&
    providerRequiresAPIKey(settings.provider) &&
    providerRequiresAPIKey(draft.provider) &&
    settings.provider !== draft.provider
  );
}

/**
 * Returns the saved key-using provider label when switching to a Photon
 * provider will remove a saved SQLite API key on save; otherwise null.
 */
export function savedKeyRemovalProviderOnSwitch(
  settings: LocationLookupSettingsView,
  draft: LocationLookupDraft,
): LocationLookupProvider | null {
  if (
    settings.api_key_set &&
    providerRequiresAPIKey(settings.provider) &&
    !providerRequiresAPIKey(draft.provider) &&
    !isLocationFieldLocked(settings, 'api_key')
  ) {
    return settings.provider;
  }
  return null;
}

export function hasLocationLookupChanges(
  settings: LocationLookupSettingsView,
  draft: LocationLookupDraft,
): boolean {
  if (!isLocationFieldLocked(settings, 'enabled') && draft.enabled !== settings.enabled)
    return true;
  if (!isLocationFieldLocked(settings, 'provider') && draft.provider !== settings.provider)
    return true;
  if (
    draft.provider === 'photon_self_hosted' &&
    !isLocationFieldLocked(settings, 'self_hosted_url') &&
    draft.selfHostedURL.trim() !== settings.self_hosted_url.trim()
  ) {
    return true;
  }
  if (
    providerRequiresAPIKey(draft.provider) &&
    !isLocationAPIKeyManaged(settings) &&
    (draft.apiKey.trim() !== '' || draft.clearAPIKey)
  ) {
    return true;
  }
  return false;
}

export function validateLocationLookupField(
  settings: LocationLookupSettingsView,
  draft: LocationLookupDraft,
): LocationLookupValidationError | null {
  const hasEffectiveKey =
    draft.apiKey.trim() !== '' ||
    (hasSavedKeyForDraftProvider(settings, draft) && !draft.clearAPIKey);

  if (draft.enabled) {
    if (draft.provider === 'photon_self_hosted' && !draft.selfHostedURL.trim()) {
      return {
        field: 'self_hosted_url',
        message: isLocationFieldLocked(settings, 'self_hosted_url')
          ? 'Self-hosted Photon URL is managed by config and not set. Configure it in your server config file or environment variables before enabling.'
          : 'Enter a self-hosted Photon URL before enabling outside location lookup.',
      };
    }
    if (providerRequiresAPIKey(draft.provider) && !hasEffectiveKey) {
      if (isLocationAPIKeyManaged(settings)) {
        return {
          field: isSwitchingKeyProviderWithSavedKey(settings, draft) ? 'provider' : 'api_key',
          message:
            'API key is managed by config and not available for this provider. Update your server config file or environment variables before enabling.',
        };
      }
      return {
        field: 'api_key',
        message:
          draft.provider === 'mapbox'
            ? 'Enter a Mapbox access token before enabling outside location lookup.'
            : 'Enter a Google Places API key before enabling outside location lookup.',
      };
    }
  }

  if (isSwitchingKeyProviderWithSavedKey(settings, draft)) {
    if (isLocationAPIKeyManaged(settings)) {
      return {
        field: 'provider',
        message:
          'Cannot switch between Google Places and Mapbox while the API key is managed by config.',
      };
    }
    if (draft.apiKey.trim() === '' && !draft.clearAPIKey) {
      return {
        field: 'api_key',
        message:
          draft.provider === 'mapbox'
            ? 'Enter a Mapbox access token or check Clear saved key when switching providers.'
            : 'Enter a Google Places API key or check Clear saved key when switching providers.',
      };
    }
  }

  return null;
}

export function validateLocationLookupDraft(
  settings: LocationLookupSettingsView,
  draft: LocationLookupDraft,
): string | null {
  return validateLocationLookupField(settings, draft)?.message ?? null;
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
    if (isLocationFieldLocked(settings, 'self_hosted_url')) {
      return 'Self-hosted Photon URL is managed by config and not set. Configure OUTPOST_LOCATION_LOOKUP_SELF_HOSTED_URL or outpost.toml before testing.';
    }
    return 'Enter a self-hosted Photon URL before testing.';
  }
  if (providerRequiresAPIKey(draft.provider)) {
    const hasUsableKey =
      draft.apiKey.trim() !== '' ||
      (hasSavedKeyForDraftProvider(settings, draft) && !draft.clearAPIKey);
    if (!hasUsableKey) {
      if (isLocationAPIKeyManaged(settings)) {
        if (isSwitchingKeyProviderWithSavedKey(settings, draft)) {
          return 'API key is managed by config for another provider. Update your server config file or environment variables before testing.';
        }
        if (
          isLocationFieldLocked(settings, 'provider') &&
          !isLocationFieldLocked(settings, 'api_key')
        ) {
          return 'Provider is managed by config, so the API key must also be set via OUTPOST_LOCATION_LOOKUP_API_KEY or outpost.toml before testing.';
        }
        return 'API key is managed by config and not set. Configure OUTPOST_LOCATION_LOOKUP_API_KEY or outpost.toml before testing.';
      }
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
    draft.provider === 'photon_self_hosted' &&
    !isLocationFieldLocked(settings, 'self_hosted_url') &&
    draft.selfHostedURL.trim() !== settings.self_hosted_url.trim()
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
    queryFn: async ({ signal }) =>
      requireData(await apiClient.GET(adminLocationLookupEndpoint, { signal })),
  });
}

export type StepUpRunner = (action: () => Promise<void>) => Promise<void>;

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
    sendPatch ??
    (async (body: LocationLookupPatch) =>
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
    sendTest ??
    (async (body: LocationLookupTestRequest) =>
      requireData(await apiClient.POST(adminLocationLookupTestEndpoint, { body })));

  let result: LocationLookupTestResult | undefined;
  await stepUp(async () => {
    result = await executeTest(request);
  });
  return result;
}

/**
 * Immediately marks the cached outside location lookup query disabled so the UI
 * flips Off without waiting on sequential background refetches.
 */
export async function applyLocationLookupDisabledCache(queryClient: QueryClient, userID: string) {
  const key = adminLocationLookupKey(userID);
  await queryClient.cancelQueries({ queryKey: key });
  queryClient.setQueryData<LocationLookupSettingsView>(key, (current) =>
    current ? { ...current, enabled: false } : current,
  );
}

/**
 * Updates the cached outside location lookup query immediately after
 * `disable_optional_external_calls` succeeds and schedules an authoritative refetch.
 */
export async function syncLocationLookupDisabled(queryClient: QueryClient, userID: string) {
  await applyLocationLookupDisabledCache(queryClient, userID);
  await queryClient.invalidateQueries({ queryKey: adminLocationLookupKey(userID) });
}

export interface LocationLookupControllerState {
  settings: LocationLookupSettingsView;
  externalLookupsEnabled: boolean;
  draft: LocationLookupDraft;
  unsavedEnablePending: boolean;
  fieldError: LocationLookupValidationError | null;
  savePending: boolean;
  saveError: Error | null;
  testPending: boolean;
  testError: Error | null;
  testResult: LocationLookupTestResult | null;
}

export interface LocationLookupControllerDeps {
  queryClient: QueryClient;
  userID?: string;
  stepUp: StepUpRunner;
  onToast?: (message: string) => void;
  sendPatch?: (body: LocationLookupPatch) => Promise<LocationLookupSettingsView>;
  sendTest?: (body: LocationLookupTestRequest) => Promise<LocationLookupTestResult>;
  onChange?: () => void;
}

/**
 * Stateful controller driving Outside location lookup interactions:
 * immediate switch-Off/ready switch-On saves via Step-up, unsaved-enable
 * staging when URL/key is still missing, Disable-all draft resets, inline
 * field validation, and stale in-flight "Test lookup" cancellation.
 */
export function createLocationLookupController(
  initialSettings: LocationLookupSettingsView,
  initialExternalLookupsEnabled: boolean,
  deps: LocationLookupControllerDeps,
) {
  let state: LocationLookupControllerState = {
    settings: initialSettings,
    externalLookupsEnabled: initialExternalLookupsEnabled,
    draft: createLocationLookupDraft(initialSettings),
    unsavedEnablePending: false,
    fieldError: null,
    savePending: false,
    saveError: null,
    testPending: false,
    testError: null,
    testResult: null,
  };
  let lastSyncedSig = locationLookupSignature(initialSettings);
  let testRequestVersion = 0;

  const updateState = (patch: Partial<LocationLookupControllerState>) => {
    state = { ...state, ...patch };
    deps.onChange?.();
  };

  return {
    getState: () => state,

    syncFromServer(nextSettings: LocationLookupSettingsView, nextExternalLookupsEnabled: boolean) {
      const sig = locationLookupSignature(nextSettings);
      if (sig !== lastSyncedSig) {
        lastSyncedSig = sig;
        testRequestVersion += 1;
        updateState({
          settings: nextSettings,
          externalLookupsEnabled: nextExternalLookupsEnabled,
          draft: createLocationLookupDraft(nextSettings),
          unsavedEnablePending: false,
          fieldError: null,
          testPending: false,
          testError: null,
          testResult: null,
        });
      } else if (
        nextSettings !== state.settings ||
        nextExternalLookupsEnabled !== state.externalLookupsEnabled
      ) {
        updateState({
          settings: nextSettings,
          externalLookupsEnabled: nextExternalLookupsEnabled,
        });
      }
    },

    resetAfterDisableAll() {
      testRequestVersion += 1;
      updateState({
        draft: { ...state.draft, enabled: false },
        unsavedEnablePending: false,
        fieldError: null,
        saveError: null,
        testPending: false,
        testError: null,
        testResult: null,
      });
    },

    updateDraft(patch: Partial<LocationLookupDraft>) {
      testRequestVersion += 1;
      const nextDraft = { ...state.draft, ...patch };
      updateState({
        draft: nextDraft,
        unsavedEnablePending: nextDraft.enabled ? state.unsavedEnablePending : false,
        fieldError: null,
        saveError: null,
        testPending: false,
        testError: null,
        testResult: null,
      });
    },

    async toggleEnabled(nextEnabled: boolean): Promise<void> {
      if (isLocationFieldLocked(state.settings, 'enabled') || state.savePending) return;
      testRequestVersion += 1;

      if (!nextEnabled) {
        // Server is already Off: just clear the unsaved On toggle without a network call.
        if (!state.settings.enabled) {
          updateState({
            draft: { ...state.draft, enabled: false },
            unsavedEnablePending: false,
            fieldError: null,
            saveError: null,
            testPending: false,
            testError: null,
            testResult: null,
          });
          return;
        }

        // Server is On: flipping Off saves immediately via Step-up.
        const previousEnabled = state.settings.enabled;
        updateState({
          draft: { ...state.draft, enabled: false },
          unsavedEnablePending: false,
          fieldError: null,
          saveError: null,
          savePending: true,
          testPending: false,
          testError: null,
          testResult: null,
        });
        try {
          const saved = await saveLocationLookupWithStepUp({
            queryClient: deps.queryClient,
            userID: deps.userID,
            stepUp: deps.stepUp,
            patch: { enabled: false },
            sendPatch: deps.sendPatch,
          });
          if (!saved) {
            updateState({
              draft: { ...state.draft, enabled: previousEnabled },
              savePending: false,
            });
            return;
          }
          lastSyncedSig = locationLookupSignature(saved);
          updateState({
            settings: saved,
            draft: { ...state.draft, enabled: saved.enabled },
            unsavedEnablePending: false,
            savePending: false,
          });
          deps.onToast?.('Outside location lookup is off');
        } catch (cause) {
          updateState({
            draft: { ...state.draft, enabled: previousEnabled },
            savePending: false,
            saveError:
              cause instanceof Error
                ? cause
                : new Error('Could not update outside location lookup.'),
          });
        }
        return;
      }

      // Flipping On: save immediately when config is already valid/ready; otherwise keep clearly marked unsaved state.
      const nextDraft: LocationLookupDraft = { ...state.draft, enabled: true };
      const validation = validateLocationLookupField(state.settings, nextDraft);
      if (validation) {
        updateState({
          draft: nextDraft,
          unsavedEnablePending: true,
          fieldError: null,
          saveError: null,
          testPending: false,
          testError: null,
          testResult: null,
        });
        return;
      }

      const patch = buildLocationLookupPatch(state.settings, nextDraft);
      if (Object.keys(patch).length === 0) return;

      const previousEnabled = state.settings.enabled;
      updateState({
        draft: nextDraft,
        unsavedEnablePending: false,
        fieldError: null,
        saveError: null,
        savePending: true,
        testPending: false,
        testError: null,
        testResult: null,
      });
      try {
        const saved = await saveLocationLookupWithStepUp({
          queryClient: deps.queryClient,
          userID: deps.userID,
          stepUp: deps.stepUp,
          patch,
          sendPatch: deps.sendPatch,
        });
        if (!saved) {
          updateState({
            draft: { ...state.draft, enabled: previousEnabled },
            savePending: false,
          });
          return;
        }
        lastSyncedSig = locationLookupSignature(saved);
        updateState({
          settings: saved,
          draft: createLocationLookupDraft(saved),
          unsavedEnablePending: false,
          savePending: false,
        });
        deps.onToast?.('Outside location lookup is on');
      } catch (cause) {
        updateState({
          draft: { ...state.draft, enabled: previousEnabled },
          savePending: false,
          saveError:
            cause instanceof Error ? cause : new Error('Could not enable outside location lookup.'),
        });
      }
    },

    async submitSave(): Promise<void> {
      if (state.savePending) return;
      const validation = validateLocationLookupField(state.settings, state.draft);
      if (validation) {
        updateState({ fieldError: validation, saveError: null });
        return;
      }

      const patch = buildLocationLookupPatch(state.settings, state.draft);
      if (Object.keys(patch).length === 0) return;

      updateState({ fieldError: null, saveError: null, savePending: true });
      try {
        const saved = await saveLocationLookupWithStepUp({
          queryClient: deps.queryClient,
          userID: deps.userID,
          stepUp: deps.stepUp,
          patch,
          sendPatch: deps.sendPatch,
        });
        if (!saved) {
          updateState({ savePending: false });
          return;
        }
        lastSyncedSig = locationLookupSignature(saved);
        testRequestVersion += 1;
        updateState({
          settings: saved,
          draft: createLocationLookupDraft(saved),
          unsavedEnablePending: false,
          fieldError: null,
          savePending: false,
          testPending: false,
          testError: null,
          testResult: null,
        });
        deps.onToast?.(
          patch.enabled !== undefined && Object.keys(patch).length === 1
            ? saved.enabled
              ? 'Outside location lookup is on'
              : 'Outside location lookup is off'
            : 'Outside location lookup settings saved',
        );
      } catch (cause) {
        updateState({
          savePending: false,
          saveError:
            cause instanceof Error
              ? cause
              : new Error('Could not save outside location lookup settings.'),
        });
      }
    },

    async runTestLookup(): Promise<void> {
      const disabledReason = getLocationLookupTestDisabledReason(
        state.settings,
        state.draft,
        state.externalLookupsEnabled,
      );
      if (disabledReason) return;

      const reqVersion = ++testRequestVersion;
      const request = buildLocationLookupTestRequest(state.draft);
      updateState({
        testPending: true,
        testError: null,
        testResult: null,
      });
      try {
        const result = await runLocationLookupTestWithStepUp({
          stepUp: deps.stepUp,
          request,
          sendTest: deps.sendTest,
        });
        if (testRequestVersion !== reqVersion) return;
        updateState({
          testPending: false,
          ...(result ? { testResult: result } : {}),
        });
      } catch (cause) {
        if (testRequestVersion !== reqVersion) return;
        updateState({
          testPending: false,
          testError: cause instanceof Error ? cause : new Error('Location lookup test failed.'),
        });
      }
    },
  };
}
