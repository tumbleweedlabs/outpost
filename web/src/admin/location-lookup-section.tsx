import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { CheckCircle2, Info, KeyRound, Lock, MapPin, XCircle } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ActionError, Field, SecretField, useAction } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { showToast } from '../components/ui/toast';
import {
  adminLocationLookupEndpoint,
  buildLocationLookupPatch,
  buildLocationLookupTestRequest,
  createLocationLookupDraft,
  getLocationLookupTestDisabledReason,
  hasLocationLookupChanges,
  hasSavedKeyForDraftProvider,
  isLocationAPIKeyManaged,
  isLocationFieldLocked,
  isSwitchingKeyProviderWithSavedKey,
  LOCATION_LOOKUP_PROVIDERS,
  locationLookupSignature,
  providerLabel,
  providerRequiresAPIKey,
  runLocationLookupTestWithStepUp,
  saveLocationLookupWithStepUp,
  useAdminLocationLookup,
  validateLocationLookupDraft,
  type LocationLookupDraft,
  type LocationLookupProvider,
  type LocationLookupSettingsView,
  type LocationLookupTestResult,
} from './location-lookup-queries';
import './location-lookup-section.css';

export interface LocationLookupSectionProps {
  userID?: string;
  state?: LocationLookupSettingsView;
  externalLookupsEnabled: boolean;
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
            <Link to="/admin/connected-accounts">Connected accounts</Link> → Servers on your own network.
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
}: LocationLookupSectionProps) {
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const liveQuery = useAdminLocationLookup(userID ?? '', controlledState === undefined && Boolean(userID));
  const current = controlledState ?? liveQuery.data;
  const sig = current ? locationLookupSignature(current) : '';
  const lastSyncedSigRef = useRef(sig);
  const [draft, setDraft] = useState<LocationLookupDraft | null>(() =>
    current ? createLocationLookupDraft(current) : null,
  );
  const [testResult, setTestResult] = useState<LocationLookupTestResult | null>(null);
  const saveAction = useAction();
  const testAction = useAction();

  useEffect(() => {
    if (!current) return;
    if (sig !== lastSyncedSigRef.current || !draft) {
      lastSyncedSigRef.current = sig;
      setDraft(createLocationLookupDraft(current));
      setTestResult(null);
    }
  }, [current, sig, draft]);

  const headingID = useId();
  const providerID = useId();
  const urlHintID = useId();
  const clearKeyID = useId();

  if (!current || !draft) {
    return (
      <div className="admin-setting-row admin-location-lookup-row" data-testid="location-lookup-row">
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

  const updateDraft = (patch: Partial<LocationLookupDraft>) => {
    saveAction.clearError();
    testAction.clearError();
    setTestResult(null);
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const enabledLocked = isLocationFieldLocked(current, 'enabled');
  const providerLocked = isLocationFieldLocked(current, 'provider');
  const selfHostedURLLocked = isLocationFieldLocked(current, 'self_hosted_url');
  const apiKeyFieldLocked = isLocationFieldLocked(current, 'api_key');
  const apiKeyManaged = isLocationAPIKeyManaged(current);
  const hasSavedKey = hasSavedKeyForDraftProvider(current, draft);
  const switchingKeyProvider = isSwitchingKeyProviderWithSavedKey(current, draft);
  const selectedProviderLabel = providerLabel(draft.provider);
  const keyNoun = draft.provider === 'mapbox' ? 'access token' : 'API key';
  const dirty = hasLocationLookupChanges(current, draft);
  const testDisabledReason = getLocationLookupTestDisabledReason(current, draft, externalLookupsEnabled);

  const handleSave = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    saveAction.clearError();

    const validationError = validateLocationLookupDraft(current, draft);
    if (validationError) {
      void saveAction.run(async () => {
        throw new Error(validationError);
      });
      return;
    }

    const patch = buildLocationLookupPatch(current, draft);
    if (Object.keys(patch).length === 0) return;

    void saveAction.run(async () => {
      const saved = await saveLocationLookupWithStepUp({
        queryClient,
        userID,
        stepUp,
        patch,
      });
      if (!saved) return; // User dismissed Step-up Re-authentication prompt.
      lastSyncedSigRef.current = locationLookupSignature(saved);
      setDraft(createLocationLookupDraft(saved));
      setTestResult(null);
      showToast({
        message:
          patch.enabled !== undefined && Object.keys(patch).length === 1
            ? saved.enabled
              ? 'Outside location lookup is on'
              : 'Outside location lookup is off'
            : 'Outside location lookup settings saved',
      });
    });
  };

  const handleTestLookup = () => {
    if (testDisabledReason) return;
    testAction.clearError();
    setTestResult(null);
    const request = buildLocationLookupTestRequest(current, draft);
    void testAction.run(async () => {
      const result = await runLocationLookupTestWithStepUp({
        stepUp,
        request,
      });
      if (result) {
        setTestResult(result);
      }
    });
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
        {current.enabled && !externalLookupsEnabled && (
          <small className="muted" data-testid="location-lookup-paused-note">
            Paused while Optional external lookups is turned off above.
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
            checked={draft.enabled}
            disabled={enabledLocked || saveAction.pending}
            onChange={(event) => updateDraft({ enabled: event.currentTarget.checked })}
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
              disabled={providerLocked || saveAction.pending}
              onChange={(event) =>
                updateDraft({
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
          </div>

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
                disabled={selfHostedURLLocked || saveAction.pending}
                aria-describedby={urlHintID}
                {...identifierInputProps}
                onChange={(event) => updateDraft({ selfHostedURL: event.currentTarget.value })}
              />
              <small id={urlHintID} className="muted admin-location-lookup-hint">
                {selfHostedURLLocked ? (
                  'Configured by your server config file or environment variables.'
                ) : (
                  <>
                    Loopback (<code>127.0.0.1</code>) and public HTTPS work directly. Private LAN or Docker origins
                    (such as <code>http://photon:2322</code>) must be approved in{' '}
                    <Link to="/admin/connected-accounts">Connected accounts</Link> → Servers on your own network.
                  </>
                )}
              </small>
            </div>
          )}

          {providerRequiresAPIKey(draft.provider) && (
            <div className="admin-location-lookup-field">
              {(apiKeyManaged || hasSavedKey) && (
                <div className="admin-location-lookup-lock-row">
                  {apiKeyManaged && <ManagedBadge testID="location-lookup-api-key-managed-badge" />}
                  {hasSavedKey && !draft.clearAPIKey && (
                    <span className="admin-setting-badge" data-testid="location-lookup-api-key-saved">
                      <KeyRound size={12} aria-hidden="true" />
                      Saved (encrypted)
                    </span>
                  )}
                </div>
              )}
              <SecretField
                label={draft.provider === 'mapbox' ? 'Mapbox access token' : 'Google Places API key'}
                name="location_lookup_api_key"
                testID="location-lookup-api-key"
                reveal={keyNoun}
                maxLength={4096}
                autoComplete="off"
                enterKeyHint="done"
                value={draft.apiKey}
                disabled={apiKeyManaged || draft.clearAPIKey || saveAction.pending}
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
                onChange={(event) => updateDraft({ apiKey: event.currentTarget.value, clearAPIKey: false })}
              />
              {(hasSavedKey || switchingKeyProvider) && !apiKeyManaged && (
                <label className="check-field admin-location-lookup-clear-key" htmlFor={clearKeyID}>
                  <input
                    id={clearKeyID}
                    type="checkbox"
                    checked={draft.clearAPIKey}
                    disabled={saveAction.pending}
                    data-testid="location-lookup-clear-api-key"
                    onChange={(event) =>
                      updateDraft({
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
                Typed location text is sent to <strong>{selectedProviderLabel}</strong> through this server. No GPS or
                device coordinates, browser IP addresses, or event titles are sent. Users can still opt out in Sign-in
                &amp; security.
              </p>
              {draft.provider === 'mapbox' && (
                <p data-testid="location-lookup-mapbox-terms-note">
                  Mapbox Search Box terms restrict permanent storage of returned place data unless covered by your
                  Mapbox agreement.
                </p>
              )}
            </div>
          </div>

          <div className="admin-location-lookup-actions">
            <button
              type="submit"
              className="primary-button"
              disabled={!dirty || saveAction.pending}
              aria-busy={saveAction.pending || undefined}
              data-testid="location-lookup-save-button"
            >
              {saveAction.pending ? 'Saving…' : 'Save changes'}
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={testAction.pending || Boolean(testDisabledReason)}
              aria-busy={testAction.pending || undefined}
              data-testid="location-lookup-test-button"
              onClick={handleTestLookup}
            >
              <MapPin size={14} aria-hidden="true" />
              {testAction.pending ? 'Testing…' : 'Test lookup'}
            </button>
          </div>

          {testDisabledReason && (
            <p className="muted admin-location-lookup-test-hint" data-testid="location-lookup-test-disabled-reason">
              {testDisabledReason}
            </p>
          )}

          <ActionError error={saveAction.error} />
          <ActionError error={testAction.error} />
          {testResult && <LocationLookupTestResultBanner result={testResult} />}
        </form>
      </dd>
    </div>
  );
}
