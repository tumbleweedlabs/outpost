import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { AlertTriangle, CheckCircle2, Info, KeyRound, Lock, MapPin, XCircle } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ActionError, Field, SecretField } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { showToast } from '../components/ui/toast';
import {
  adminLocationLookupEndpoint,
  createLocationLookupController,
  getLocationLookupTestDisabledReason,
  hasLocationLookupChanges,
  hasSavedKeyForDraftProvider,
  isLocationAPIKeyManaged,
  isLocationFieldLocked,
  isSwitchingKeyProviderWithSavedKey,
  LOCATION_LOOKUP_PROVIDERS,
  providerLabel,
  providerRequiresAPIKey,
  savedKeyRemovalProviderOnSwitch,
  useAdminLocationLookup,
  type LocationLookupProvider,
  type LocationLookupSettingsView,
  type LocationLookupTestResult,
} from './location-lookup-queries';
import './location-lookup-section.css';

export interface LocationLookupSectionProps {
  userID?: string;
  state?: LocationLookupSettingsView;
  externalLookupsEnabled: boolean;
  /** Monotonic counter incremented whenever "Disable optional external calls" succeeds. */
  resetGeneration?: number;
  /** Optional external controller (primarily for interactive unit tests). */
  controller?: ReturnType<typeof createLocationLookupController>;
}

const identifierInputProps = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'none',
  spellCheck: false,
} as const;

function ManagedBadge({ testID }: { testID: string }) {
  return (
    <span className="admin-setting-badge" data-testid={testID}>
      <Lock size={12} aria-hidden="true" />
      Managed by config
    </span>
  );
}

export function LocationLookupTestResultBanner({ result }: { result: LocationLookupTestResult }) {
  if (result.ok) {
    const countLabel = result.result_count === 1 ? '1 result' : `${result.result_count} results`;
    return (
      <div
        className="admin-location-lookup-notice"
        data-tone="ok"
        role="status"
        data-testid="location-lookup-test-result"
      >
        <CheckCircle2 size={16} aria-hidden="true" />
        <div className="admin-location-lookup-notice-body">
          <p>
            Lookup succeeded for <strong>{providerLabel(result.provider)}</strong> in{' '}
            <strong>{result.latency_ms} ms</strong> ({countLabel}).
          </p>
          {result.sample_location && (
            <p className="admin-location-lookup-sample">
              Sample match: <strong>{result.sample_location}</strong>
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className="admin-location-lookup-notice"
      data-tone="err"
      role="alert"
      data-testid="location-lookup-test-result"
    >
      <XCircle size={16} aria-hidden="true" />
      <div className="admin-location-lookup-notice-body">
        <p>{result.error || 'Location lookup test failed.'}</p>
        {result.private_origin_blocked && (
          <p data-testid="location-lookup-private-origin-guidance">
            {result.private_origin ? (
              <>
                Approve <code>{result.private_origin}</code> in{' '}
              </>
            ) : (
              <>Approve this private or Docker origin in </>
            )}
            <Link to="/admin/connected-accounts">Connected accounts</Link> → Servers on your own
            network.
          </p>
        )}
      </div>
    </div>
  );
}

export function LocationLookupSection({
  userID,
  state: controlledState,
  externalLookupsEnabled,
  resetGeneration = 0,
  controller: externalController,
}: LocationLookupSectionProps) {
  const liveQuery = useAdminLocationLookup(
    userID ?? '',
    controlledState === undefined && externalController === undefined && Boolean(userID),
  );
  const current = externalController?.getState().settings ?? controlledState ?? liveQuery.data;
  const headingID = useId();

  if (!current) {
    return (
      <div
        className="admin-setting-row admin-location-lookup-row"
        data-testid="location-lookup-row"
      >
        <dt id={headingID}>Outside location lookup</dt>
        <dd className="admin-setting-value">
          {liveQuery.error ? (
            <ActionError error={liveQuery.error} />
          ) : (
            <span className="muted">Loading outside location lookup settings…</span>
          )}
        </dd>
      </div>
    );
  }

  return (
    <LocationLookupLoaded
      headingID={headingID}
      userID={userID}
      settings={current}
      externalLookupsEnabled={externalLookupsEnabled}
      resetGeneration={resetGeneration}
      externalController={externalController}
    />
  );
}

function LocationLookupLoaded({
  headingID,
  userID,
  settings,
  externalLookupsEnabled,
  resetGeneration,
  externalController,
}: {
  headingID: string;
  userID?: string;
  settings: LocationLookupSettingsView;
  externalLookupsEnabled: boolean;
  resetGeneration: number;
  externalController?: ReturnType<typeof createLocationLookupController>;
}) {
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const [, setTick] = useState(0);

  const depsRef = useRef({ queryClient, userID, stepUp });
  depsRef.current = { queryClient, userID, stepUp };

  const controllerRef = useRef<ReturnType<typeof createLocationLookupController> | null>(null);
  if (!externalController && !controllerRef.current) {
    controllerRef.current = createLocationLookupController(settings, externalLookupsEnabled, {
      get queryClient() {
        return depsRef.current.queryClient;
      },
      get userID() {
        return depsRef.current.userID;
      },
      stepUp: (action) => depsRef.current.stepUp(action),
      onToast: (message) => showToast({ message }),
      onChange: () => setTick((n) => n + 1),
    });
  }
  const controller = externalController ?? controllerRef.current!;

  useEffect(() => {
    if (!externalController) {
      controller.syncFromServer(settings, externalLookupsEnabled);
    }
  }, [controller, externalController, settings, externalLookupsEnabled]);

  const lastResetGenRef = useRef(resetGeneration);
  useEffect(() => {
    if (resetGeneration !== lastResetGenRef.current) {
      lastResetGenRef.current = resetGeneration;
      controller.resetAfterDisableAll();
    }
  }, [controller, resetGeneration]);

  const providerID = useId();
  const providerErrorID = useId();
  const urlHintID = useId();
  const urlErrorID = useId();
  const apiKeyErrorID = useId();
  const clearKeyID = useId();

  const state = controller.getState();
  const current = state.settings;
  const draft = state.draft;

  const enabledLocked = isLocationFieldLocked(current, 'enabled');
  const providerLocked = isLocationFieldLocked(current, 'provider');
  const selfHostedURLLocked = isLocationFieldLocked(current, 'self_hosted_url');
  const apiKeyFieldLocked = isLocationFieldLocked(current, 'api_key');
  const apiKeyManaged = isLocationAPIKeyManaged(current);
  const hasSavedKey = hasSavedKeyForDraftProvider(current, draft);
  const switchingKeyProvider = isSwitchingKeyProviderWithSavedKey(current, draft);
  const removedKeyProvider = savedKeyRemovalProviderOnSwitch(current, draft);
  const selectedProviderLabel = providerLabel(draft.provider);
  const keyNoun = draft.provider === 'mapbox' ? 'access token' : 'API key';
  const dirty = hasLocationLookupChanges(current, draft);
  const testDisabledReason = getLocationLookupTestDisabledReason(
    current,
    draft,
    state.externalLookupsEnabled,
  );

  const providerError = state.fieldError?.field === 'provider' ? state.fieldError.message : null;
  const urlError = state.fieldError?.field === 'self_hosted_url' ? state.fieldError.message : null;
  const apiKeyError = state.fieldError?.field === 'api_key' ? state.fieldError.message : null;
  const urlDescribedBy = [urlHintID, urlError ? urlErrorID : undefined].filter(Boolean).join(' ');

  const handleSave = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void controller.submitSave();
  };

  return (
    <div className="admin-setting-row admin-location-lookup-row" data-testid="location-lookup-row">
      <dt id={headingID}>Outside location lookup</dt>
      <dd className="admin-setting-value">
        <span>
          {current.enabled
            ? `On (${providerLabel(current.provider)}). Calendar suggests outside addresses and businesses through this server.`
            : 'Off. Calendar only suggests local Contacts addresses and past events.'}
        </span>
        {current.enabled && !state.externalLookupsEnabled && (
          <small className="muted" data-testid="location-lookup-paused-note">
            Paused while Optional external lookups is turned off above.
          </small>
        )}
        {state.unsavedEnablePending && (
          <small
            className="admin-location-lookup-unsaved-note"
            role="status"
            data-testid="location-lookup-unsaved-enable-note"
          >
            Unsaved — enter the required provider settings below, then click Save changes to turn
            on.
          </small>
        )}
        {enabledLocked && (
          <span className="admin-setting-badges">
            <ManagedBadge testID="location-lookup-enabled-managed-badge" />
          </span>
        )}
      </dd>
      <dd className="admin-setting-action">
        <label className="admin-switch">
          <input
            type="checkbox"
            role="switch"
            data-testid="location-lookup-switch"
            aria-checked={draft.enabled}
            checked={draft.enabled}
            disabled={enabledLocked || state.savePending}
            onChange={(event) => void controller.toggleEnabled(event.currentTarget.checked)}
          />
          <span className="sr-only">Outside location lookup</span>
        </label>
      </dd>

      <dd className="admin-location-lookup-config">
        <form
          className="admin-location-lookup-form"
          method="post"
          action={adminLocationLookupEndpoint}
          aria-labelledby={headingID}
          noValidate
          onSubmit={handleSave}
        >
          <div className="admin-location-lookup-field">
            <div className="admin-location-lookup-label-row">
              <label htmlFor={providerID}>Provider</label>
              {providerLocked && <ManagedBadge testID="location-lookup-provider-managed-badge" />}
            </div>
            <select
              id={providerID}
              name="location_lookup_provider"
              data-testid="location-lookup-provider"
              value={draft.provider}
              disabled={providerLocked || state.savePending}
              aria-invalid={providerError ? 'true' : undefined}
              aria-describedby={providerError ? providerErrorID : undefined}
              onChange={(event) =>
                controller.updateDraft({
                  provider: event.currentTarget.value as LocationLookupProvider,
                  apiKey: '',
                  clearAPIKey: false,
                })
              }
            >
              {LOCATION_LOOKUP_PROVIDERS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            {providerError && (
              <p
                id={providerErrorID}
                role="alert"
                className="inline-error admin-location-lookup-field-error"
                data-testid="location-lookup-provider-error"
              >
                {providerError}
              </p>
            )}
          </div>

          {removedKeyProvider && (
            <div
              className="admin-location-lookup-notice"
              data-tone="warn"
              role="note"
              data-testid="location-lookup-key-removal-notice"
            >
              <AlertTriangle size={16} aria-hidden="true" />
              <div className="admin-location-lookup-notice-body">
                <p>
                  Saving will remove your saved <strong>{providerLabel(removedKeyProvider)}</strong>{' '}
                  {removedKeyProvider === 'mapbox' ? 'access token' : 'API key'}.
                </p>
              </div>
            </div>
          )}

          {draft.provider === 'photon_self_hosted' && (
            <div className="admin-location-lookup-field">
              {selfHostedURLLocked && (
                <div className="admin-location-lookup-lock-row">
                  <ManagedBadge testID="location-lookup-url-managed-badge" />
                </div>
              )}
              <Field
                label="Self-hosted Photon URL"
                name="location_lookup_self_hosted_url"
                testID="location-lookup-self-hosted-url"
                type="url"
                maxLength={2048}
                enterKeyHint="done"
                placeholder="http://127.0.0.1:2322"
                value={draft.selfHostedURL}
                disabled={selfHostedURLLocked || state.savePending}
                aria-invalid={urlError ? 'true' : undefined}
                aria-describedby={urlDescribedBy}
                {...identifierInputProps}
                onChange={(event) =>
                  controller.updateDraft({ selfHostedURL: event.currentTarget.value })
                }
              />
              <small id={urlHintID} className="muted admin-location-lookup-hint">
                {selfHostedURLLocked ? (
                  'Configured by your server config file or environment variables.'
                ) : (
                  <>
                    Loopback (<code>127.0.0.1</code>) and public HTTPS work directly. Private LAN or
                    Docker origins (such as <code>http://photon:2322</code>) must be approved in{' '}
                    <Link to="/admin/connected-accounts">Connected accounts</Link> → Servers on your
                    own network.
                  </>
                )}
              </small>
              {urlError && (
                <p
                  id={urlErrorID}
                  role="alert"
                  className="inline-error admin-location-lookup-field-error"
                  data-testid="location-lookup-url-error"
                >
                  {urlError}
                </p>
              )}
            </div>
          )}

          {providerRequiresAPIKey(draft.provider) && (
            <div className="admin-location-lookup-field">
              {(apiKeyManaged || (hasSavedKey && !draft.clearAPIKey)) && (
                <div className="admin-location-lookup-lock-row">
                  {apiKeyManaged && <ManagedBadge testID="location-lookup-api-key-managed-badge" />}
                  {hasSavedKey && !apiKeyManaged && !draft.clearAPIKey && (
                    <span
                      className="admin-setting-badge"
                      data-testid="location-lookup-api-key-saved"
                    >
                      <KeyRound size={12} aria-hidden="true" />
                      Saved (encrypted)
                    </span>
                  )}
                </div>
              )}
              <SecretField
                label={
                  draft.provider === 'mapbox' ? 'Mapbox access token' : 'Google Places API key'
                }
                name="location_lookup_api_key"
                testID="location-lookup-api-key"
                reveal={keyNoun}
                maxLength={4096}
                autoComplete="off"
                enterKeyHint="done"
                value={draft.apiKey}
                disabled={apiKeyManaged || draft.clearAPIKey || state.savePending}
                aria-invalid={apiKeyError ? 'true' : undefined}
                aria-describedby={apiKeyError ? apiKeyErrorID : undefined}
                placeholder={
                  hasSavedKey && !draft.clearAPIKey
                    ? 'Saved'
                    : draft.provider === 'mapbox'
                      ? 'Enter Mapbox access token'
                      : 'Enter Google Places API key'
                }
                hint={
                  apiKeyFieldLocked
                    ? 'Configured by your server config file or environment variables.'
                    : apiKeyManaged
                      ? 'Managed by config — set OUTPOST_LOCATION_LOOKUP_API_KEY (or location_lookup.api_key in outpost.toml) when the provider is set by config.'
                      : switchingKeyProvider
                        ? `Enter a new ${keyNoun} for ${selectedProviderLabel} (or check Clear saved key if turning off).`
                        : hasSavedKey
                          ? `A ${keyNoun} is saved and encrypted. Leave blank to keep it, enter a new one to replace it, or clear it below.`
                          : `Stored encrypted under the Instance Master Key. Never returned to browsers or logged.`
                }
                onChange={(event) =>
                  controller.updateDraft({ apiKey: event.currentTarget.value, clearAPIKey: false })
                }
              />
              {apiKeyError && (
                <p
                  id={apiKeyErrorID}
                  role="alert"
                  className="inline-error admin-location-lookup-field-error"
                  data-testid="location-lookup-api-key-error"
                >
                  {apiKeyError}
                </p>
              )}
              {(hasSavedKey || switchingKeyProvider) && !apiKeyManaged && (
                <label className="check-field admin-location-lookup-clear-key" htmlFor={clearKeyID}>
                  <input
                    id={clearKeyID}
                    type="checkbox"
                    checked={draft.clearAPIKey}
                    disabled={state.savePending}
                    data-testid="location-lookup-clear-api-key"
                    onChange={(event) =>
                      controller.updateDraft({
                        clearAPIKey: event.currentTarget.checked,
                        ...(event.currentTarget.checked ? { apiKey: '' } : {}),
                      })
                    }
                  />
                  <span>Clear saved key</span>
                </label>
              )}
            </div>
          )}

          <div
            className="admin-location-lookup-notice"
            role="note"
            data-testid="location-lookup-privacy-notice"
          >
            <Info size={16} aria-hidden="true" />
            <div className="admin-location-lookup-notice-body">
              <p>
                Typed location text is sent to <strong>{selectedProviderLabel}</strong> through this
                server. No GPS or device coordinates, browser IP addresses, or event titles are
                sent. Users can still opt out in Sign-in &amp; security.
              </p>
              {draft.provider === 'mapbox' && (
                <p data-testid="location-lookup-mapbox-terms-note">
                  Mapbox Search Box terms restrict permanent storage of returned place data unless
                  covered by your Mapbox agreement.
                </p>
              )}
            </div>
          </div>

          <div className="admin-location-lookup-actions">
            <button
              type="submit"
              className="primary-button"
              disabled={!dirty || state.savePending}
              aria-busy={state.savePending || undefined}
              data-testid="location-lookup-save-button"
            >
              {state.savePending ? 'Saving…' : 'Save changes'}
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={state.testPending || Boolean(testDisabledReason)}
              aria-busy={state.testPending || undefined}
              data-testid="location-lookup-test-button"
              onClick={() => void controller.runTestLookup()}
            >
              <MapPin size={14} aria-hidden="true" />
              {state.testPending ? 'Testing…' : 'Test lookup'}
            </button>
          </div>

          {testDisabledReason && (
            <p
              className="muted admin-location-lookup-test-hint"
              data-testid="location-lookup-test-disabled-reason"
            >
              {testDisabledReason}
            </p>
          )}

          <ActionError error={state.saveError} />
          <ActionError error={state.testError} />
          {state.testResult && <LocationLookupTestResultBanner result={state.testResult} />}
        </form>
      </dd>
    </div>
  );
}
