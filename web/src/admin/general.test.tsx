import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { APIError } from '../api/result';
import type { components } from '../api/schema';
import { formatOptionalExternalCallsError, General, minutesText } from './general';
import {
  adminLocationLookupKey,
  buildLocationLookupPatch,
  buildLocationLookupTestRequest,
  createLocationLookupController,
  createLocationLookupDraft,
  getLocationLookupTestDisabledReason,
  hasLocationLookupChanges,
  isLocationAPIKeyManaged,
  isLocationFieldLocked,
  runLocationLookupTestWithStepUp,
  saveLocationLookupWithStepUp,
  syncLocationLookupDisabled,
  validateLocationLookupDraft,
  type LocationLookupTestResult,
} from './location-lookup-queries';
import { LocationLookupSection, LocationLookupTestResultBanner } from './location-lookup-section';

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    children,
    className,
  }: {
    to: string;
    children: React.ReactNode;
    className?: string;
  }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
}));

vi.mock('../account/step-up', () => ({
  useStepUp:
    () =>
    async <T,>(fn: () => Promise<T>) =>
      fn(),
}));

type GeneralSetting = components['schemas']['GeneralSetting'];
type LocationLookupSettingsView = components['schemas']['LocationLookupSettingsView'];

function makeLocationLookup(
  overrides: Partial<LocationLookupSettingsView> = {},
): LocationLookupSettingsView {
  return {
    enabled: false,
    provider: 'photon_public',
    self_hosted_url: '',
    api_key_set: false,
    managed_fields: [],
    sources: {
      enabled: { source: 'default', locked: false, managed_by_config: false },
      provider: { source: 'default', locked: false, managed_by_config: false },
      self_hosted_url: { source: 'default', locked: false, managed_by_config: false },
      api_key: { source: 'default', locked: false, managed_by_config: false },
    },
    ...overrides,
  };
}

function makeSetting(
  key: string,
  value: unknown,
  opts: Partial<GeneralSetting> = {},
): GeneralSetting {
  return {
    key,
    value,
    source: 'default',
    locked: false,
    managed_by_config: false,
    restart_required: false,
    ...opts,
  };
}

function renderGeneral(
  settings: GeneralSetting[],
  locationLookup: LocationLookupSettingsView = makeLocationLookup(),
): string {
  const client = new QueryClient();
  client.setQueryData(['admin', 'general', 'admin-1'], { settings });
  client.setQueryData(adminLocationLookupKey('admin-1'), locationLookup);
  client.setQueryData(['admin', 'mobile-push', 'admin-1'], {
    status: 'disabled',
    managed_by_config: false,
    locked: false,
    contact_email: '',
    contact_email_locked: false,
    using_custom_relay: false,
    notices: [],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <General userID="admin-1" />
    </QueryClientProvider>,
  );
}

describe('Admin General Privacy & optional external calls', () => {
  it('renders external lookups switch and enabled one-click Disable optional external calls action when any optional call is on', () => {
    const html = renderGeneral([
      makeSetting('instance.name', 'Outpost'),
      makeSetting('external_lookups.enabled', true),
      makeSetting('mail.dkim_dns_verification', true),
      makeSetting('web_push.enabled', true),
    ]);

    expect(html).toContain('data-testid="admin-general-privacy"');
    expect(html).toContain('data-testid="admin-general-notifications"');
    expect(html).toContain('data-testid="admin-mobile-push-section"');
    expect(html).toContain('data-testid="external-lookups-enabled-row"');
    expect(html).toContain('data-testid="external-lookups-switch"');
    expect(html).toContain('data-testid="disable-optional-external-calls-row"');
    expect(html).toContain('data-testid="disable-optional-external-calls-button"');
    expect(html).toContain('Disable optional external calls');
    expect(html).toContain('Web Push, and mobile push together.');
    expect(html).not.toMatch(/data-testid="disable-optional-external-calls-button"[^>]*disabled/);
  });

  it('enables the one-click action when only mobile_push.enabled is on', () => {
    const html = renderGeneral([
      makeSetting('instance.name', 'Outpost'),
      makeSetting('external_lookups.enabled', false),
      makeSetting('mail.dkim_dns_verification', false),
      makeSetting('web_push.enabled', false),
      makeSetting('mobile_push.enabled', true),
    ]);

    expect(html).toContain(
      'Turns off optional external lookups, outside location lookup, DKIM DNS checks, Web Push, and mobile push together.',
    );
    expect(html).not.toMatch(/data-testid="disable-optional-external-calls-button"[^>]*disabled/);
  });

  it('disables the one-click action when all optional external calls are already off', () => {
    const html = renderGeneral([
      makeSetting('instance.name', 'Outpost'),
      makeSetting('external_lookups.enabled', false),
      makeSetting('mail.dkim_dns_verification', false),
      makeSetting('web_push.enabled', false),
      makeSetting('mobile_push.enabled', false),
    ]);

    expect(html).toContain('All optional external calls are off.');
    expect(html).toMatch(
      /disabled=""[^>]*data-testid="disable-optional-external-calls-button"|data-testid="disable-optional-external-calls-button"[^>]*disabled=""/,
    );
  });

  it('names config-locked settings up front and disables the one-click action when an optional call is locked on', () => {
    const html = renderGeneral([
      makeSetting('instance.name', 'Outpost'),
      makeSetting('external_lookups.enabled', true, { locked: true, managed_by_config: true }),
      makeSetting('mail.dkim_dns_verification', true),
      makeSetting('web_push.enabled', true),
      makeSetting('mobile_push.enabled', true, { locked: true, managed_by_config: true }),
    ]);

    expect(html).toContain('Managed by config');
    expect(html).not.toContain('data-testid="external-lookups-switch"');
    expect(html).toContain(
      'Locked on by server config: Optional external lookups, Mobile push notifications.',
    );
    expect(html).toMatch(
      /disabled=""[^>]*data-testid="disable-optional-external-calls-button"|data-testid="disable-optional-external-calls-button"[^>]*disabled=""/,
    );
  });

  it('formats 409 managed_by_config into a plain-English explanation naming the setting when present', () => {
    const specificErr = new APIError(
      409,
      'managed_by_config',
      'setting is managed by config: external_lookups.enabled',
      undefined,
      {
        code: 'managed_by_config',
        detail: 'setting is managed by config: external_lookups.enabled',
      },
    );
    const specificMsg = formatOptionalExternalCallsError(specificErr);
    expect(specificMsg).toContain('Optional external lookups');
    expect(specificMsg).toContain('managed by config');
    expect(specificMsg).toContain('config file or environment');

    const mobilePushErr = new APIError(
      409,
      'managed_by_config',
      'setting is managed by config: mobile_push.enabled',
      undefined,
      {
        code: 'managed_by_config',
        detail: 'setting is managed by config: mobile_push.enabled',
      },
    );
    const mobilePushMsg = formatOptionalExternalCallsError(mobilePushErr);
    expect(mobilePushMsg).toContain('Mobile push notifications');
    expect(mobilePushMsg).toContain('managed by config');

    const genericErr = new APIError(409, 'managed_by_config', 'setting is managed by config');
    const genericMsg = formatOptionalExternalCallsError(genericErr);
    expect(genericMsg).toContain('managed by config');
    expect(genericMsg).toContain('config file or environment');
  });

  it('renders Local browser cache switch and Shared device idle timeout controls in Admin General Privacy', () => {
    const html = renderGeneral([
      makeSetting('instance.name', 'Outpost'),
      makeSetting('browser_cache.enabled', true),
      makeSetting('auth.shared_device_idle_minutes', 30),
      makeSetting('external_lookups.enabled', true),
    ]);

    expect(html).toContain('data-testid="browser-cache-enabled-row"');
    expect(html).toContain('data-testid="browser-cache-switch"');
    expect(html).toContain('Local browser cache');
    expect(html).toContain(
      'On. Users can still turn it off in User Settings → Sign-in &amp; security.',
    );
    expect(html).toContain('data-testid="shared-device-idle-row"');
    expect(html).toContain('Shared device idle timeout');
    expect(html).toContain('30 minutes');
    expect(minutesText(1)).toBe('1 minute');
    expect(minutesText(45)).toBe('45 minutes');
  });

  it('shows read-only Managed by config state when browser cache or shared device idle timeout is locked', () => {
    const html = renderGeneral([
      makeSetting('instance.name', 'Outpost'),
      makeSetting('browser_cache.enabled', false, { locked: true, managed_by_config: true }),
      makeSetting('auth.shared_device_idle_minutes', 15, { locked: true, managed_by_config: true }),
    ]);

    expect(html).toContain('data-testid="browser-cache-enabled-row"');
    expect(html).not.toContain('data-testid="browser-cache-switch"');
    expect(html).toContain('Off. Browsers do not store local caches or drafts on disk');
    expect(html).toContain('15 minutes');
    expect(html).toContain('Managed by config');
  });

  it('renders Outside location lookup in Off-by-default state under Admin General Privacy and includes it in one-click Disable optional external calls', () => {
    const html = renderGeneral([
      makeSetting('instance.name', 'Outpost'),
      makeSetting('external_lookups.enabled', true),
      makeSetting('location_lookup.enabled', false),
    ]);

    expect(html).toContain('data-testid="location-lookup-row"');
    expect(html).toContain('Outside location lookup');
    expect(html).toContain('data-testid="location-lookup-switch"');
    expect(html).toMatch(/data-testid="location-lookup-switch"[^>]*aria-checked="false"/);
    expect(html).not.toMatch(/data-testid="location-lookup-switch"[^>]*\schecked=""/);
    expect(html).toContain('Off. Calendar only suggests local Contacts addresses and past events.');

    const onlyLocationOnHtml = renderGeneral(
      [
        makeSetting('instance.name', 'Outpost'),
        makeSetting('external_lookups.enabled', false),
        makeSetting('location_lookup.enabled', true),
        makeSetting('mail.dkim_dns_verification', false),
        makeSetting('web_push.enabled', false),
        makeSetting('mobile_push.enabled', false),
      ],
      makeLocationLookup({ enabled: true }),
    );
    expect(onlyLocationOnHtml).toContain('outside location lookup');
    expect(onlyLocationOnHtml).not.toMatch(
      /data-testid="disable-optional-external-calls-button"[^>]*disabled/,
    );

    const lockedErr = new APIError(
      409,
      'managed_by_config',
      'setting is managed by config: location_lookup.enabled',
      undefined,
      {
        code: 'managed_by_config',
        detail: 'setting is managed by config: location_lookup.enabled',
      },
    );
    expect(formatOptionalExternalCallsError(lockedErr)).toContain('Outside location lookup');
  });

  it('renders all four outside location lookup providers, conditional self-hosted URL with PrivateOrigins guidance, and plain-English privacy notices including Mapbox storage terms', () => {
    const photonPublicHtml = renderGeneral(
      [makeSetting('instance.name', 'Outpost'), makeSetting('external_lookups.enabled', true)],
      makeLocationLookup({ enabled: false, provider: 'photon_public' }),
    );
    expect(photonPublicHtml).toContain('data-testid="location-lookup-provider"');
    expect(photonPublicHtml).toContain('value="photon_public"');
    expect(photonPublicHtml).toContain('Photon (Public)');
    expect(photonPublicHtml).toContain('value="photon_self_hosted"');
    expect(photonPublicHtml).toContain('Photon (Self-hosted URL)');
    expect(photonPublicHtml).toContain('value="google_places"');
    expect(photonPublicHtml).toContain('Google Places (New)');
    expect(photonPublicHtml).toContain('value="mapbox"');
    expect(photonPublicHtml).toContain('Mapbox Search Box');
    expect(photonPublicHtml).not.toContain('data-testid="location-lookup-self-hosted-url"');
    expect(photonPublicHtml).not.toContain('data-testid="location-lookup-api-key"');
    expect(photonPublicHtml).toContain('data-testid="location-lookup-privacy-notice"');
    expect(photonPublicHtml).toContain('Typed location text is sent to');
    expect(photonPublicHtml).toContain('Photon (Public)');
    expect(photonPublicHtml).toContain('No GPS or device coordinates');
    expect(photonPublicHtml).not.toContain('data-testid="location-lookup-mapbox-terms-note"');

    const selfHostedHtml = renderGeneral(
      [makeSetting('instance.name', 'Outpost'), makeSetting('external_lookups.enabled', true)],
      makeLocationLookup({
        enabled: true,
        provider: 'photon_self_hosted',
        self_hosted_url: 'http://photon:2322',
      }),
    );
    expect(selfHostedHtml).toContain('data-testid="location-lookup-self-hosted-url"');
    expect(selfHostedHtml).toContain('value="http://photon:2322"');
    expect(selfHostedHtml).not.toContain('data-testid="location-lookup-api-key"');
    expect(selfHostedHtml).toContain('href="/admin/connected-accounts"');
    expect(selfHostedHtml).toContain('Servers on your own network');
    expect(selfHostedHtml).toContain('Typed location text is sent to');
    expect(selfHostedHtml).toContain('Photon (Self-hosted URL)');

    const googleHtml = renderGeneral(
      [makeSetting('instance.name', 'Outpost'), makeSetting('external_lookups.enabled', true)],
      makeLocationLookup({ enabled: true, provider: 'google_places', api_key_set: true }),
    );
    expect(googleHtml).toContain('data-testid="location-lookup-api-key"');
    expect(googleHtml).not.toContain('data-testid="location-lookup-self-hosted-url"');
    expect(googleHtml).toContain('Google Places (New)');
    expect(googleHtml).not.toContain('data-testid="location-lookup-mapbox-terms-note"');

    const mapboxHtml = renderGeneral(
      [makeSetting('instance.name', 'Outpost'), makeSetting('external_lookups.enabled', true)],
      makeLocationLookup({ enabled: true, provider: 'mapbox', api_key_set: true }),
    );
    expect(mapboxHtml).toContain('data-testid="location-lookup-api-key"');
    expect(mapboxHtml).not.toContain('data-testid="location-lookup-self-hosted-url"');
    expect(mapboxHtml).toContain('Mapbox Search Box');
    expect(mapboxHtml).toContain('data-testid="location-lookup-mapbox-terms-note"');
    expect(mapboxHtml).toContain('permanent storage');
  });

  it('shows write-only encrypted API key indicator + clear control and builds accurate patches for set, replace, clear, and provider switch', () => {
    const savedGoogle = makeLocationLookup({
      enabled: true,
      provider: 'google_places',
      api_key_set: true,
      sources: {
        enabled: { source: 'db', locked: false, managed_by_config: false },
        provider: { source: 'db', locked: false, managed_by_config: false },
        self_hosted_url: { source: 'default', locked: false, managed_by_config: false },
        api_key: { source: 'db', locked: false, managed_by_config: false },
      },
    });
    const html = renderGeneral(
      [makeSetting('instance.name', 'Outpost'), makeSetting('external_lookups.enabled', true)],
      savedGoogle,
    );
    expect(html).toContain('data-testid="location-lookup-api-key-saved"');
    expect(html).toContain('Saved');
    expect(html).toContain('encrypted');
    expect(html).toContain('data-testid="location-lookup-clear-api-key"');
    expect(html).toContain('Clear saved key');
    // Never echoes any plaintext secret value.
    expect(html).toMatch(
      /data-testid="location-lookup-api-key"[^>]*value=""|value=""[^>]*data-testid="location-lookup-api-key"/,
    );

    // No changes initially.
    const cleanDraft = createLocationLookupDraft(savedGoogle);
    expect(hasLocationLookupChanges(savedGoogle, cleanDraft)).toBe(false);

    // Clearing the saved key while turning off produces clear_api_key: true without api_key.
    const clearDraft = { ...cleanDraft, enabled: false, clearAPIKey: true };
    expect(hasLocationLookupChanges(savedGoogle, clearDraft)).toBe(true);
    expect(buildLocationLookupPatch(savedGoogle, clearDraft)).toEqual({
      enabled: false,
      clear_api_key: true,
    });

    // Replacing the saved key sends only api_key (no clear_api_key).
    const replaceDraft = { ...cleanDraft, apiKey: 'AIzaSyNewSecretKey' };
    expect(buildLocationLookupPatch(savedGoogle, replaceDraft)).toEqual({
      api_key: 'AIzaSyNewSecretKey',
    });

    // Switching from google_places to mapbox with a new token sends provider + api_key.
    const switchDraft = {
      ...cleanDraft,
      provider: 'mapbox' as const,
      apiKey: 'pk.new_mapbox_token',
    };
    expect(buildLocationLookupPatch(savedGoogle, switchDraft)).toEqual({
      provider: 'mapbox',
      api_key: 'pk.new_mapbox_token',
    });
  });

  it('renders Managed by config badges and disabled inputs when locked by env or outpost.toml', () => {
    const lockedSelfHosted = makeLocationLookup({
      enabled: true,
      provider: 'photon_self_hosted',
      self_hosted_url: 'http://photon:2322',
      managed_fields: ['enabled', 'provider', 'self_hosted_url'],
      sources: {
        enabled: { source: 'env', locked: true, managed_by_config: true },
        provider: { source: 'toml', locked: true, managed_by_config: true },
        self_hosted_url: { source: 'env', locked: true, managed_by_config: true },
        api_key: { source: 'default', locked: false, managed_by_config: false },
      },
    });
    const htmlSelfHosted = renderGeneral(
      [
        makeSetting('instance.name', 'Outpost'),
        makeSetting('external_lookups.enabled', true),
        makeSetting('location_lookup.enabled', true, {
          source: 'env',
          locked: true,
          managed_by_config: true,
        }),
      ],
      lockedSelfHosted,
    );
    expect(htmlSelfHosted).toContain('data-testid="location-lookup-enabled-managed-badge"');
    expect(htmlSelfHosted).toContain('data-testid="location-lookup-provider-managed-badge"');
    expect(htmlSelfHosted).toContain('data-testid="location-lookup-url-managed-badge"');
    expect(htmlSelfHosted).toContain('Managed by config');
    expect(htmlSelfHosted).toMatch(
      /disabled=""[^>]*data-testid="location-lookup-switch"|data-testid="location-lookup-switch"[^>]*disabled=""/,
    );
    expect(htmlSelfHosted).toMatch(
      /disabled=""[^>]*data-testid="location-lookup-provider"|data-testid="location-lookup-provider"[^>]*disabled=""/,
    );
    expect(htmlSelfHosted).toMatch(
      /disabled=""[^>]*data-testid="location-lookup-self-hosted-url"|data-testid="location-lookup-self-hosted-url"[^>]*disabled=""/,
    );
    expect(htmlSelfHosted).toContain('Locked on by server config: Outside location lookup.');

    // When provider is locked to google_places by config, api_key is also managed by config
    // (backend ignores DB api_key when provider comes from env/toml), and clear button is hidden.
    const lockedKeyProvider = makeLocationLookup({
      enabled: true,
      provider: 'google_places',
      api_key_set: true,
      managed_fields: ['provider', 'api_key'],
      sources: {
        enabled: { source: 'db', locked: false, managed_by_config: false },
        provider: { source: 'toml', locked: true, managed_by_config: true },
        self_hosted_url: { source: 'default', locked: false, managed_by_config: false },
        api_key: { source: 'env', locked: true, managed_by_config: true },
      },
    });
    expect(isLocationFieldLocked(lockedKeyProvider, 'provider')).toBe(true);
    expect(isLocationAPIKeyManaged(lockedKeyProvider)).toBe(true);

    const htmlKeyLocked = renderGeneral(
      [makeSetting('instance.name', 'Outpost'), makeSetting('external_lookups.enabled', true)],
      lockedKeyProvider,
    );
    expect(htmlKeyLocked).toContain('data-testid="location-lookup-api-key-managed-badge"');
    expect(htmlKeyLocked).not.toContain('data-testid="location-lookup-api-key-saved"');
    expect(htmlKeyLocked).toMatch(
      /disabled=""[^>]*data-testid="location-lookup-api-key"|data-testid="location-lookup-api-key"[^>]*disabled=""/,
    );
    expect(htmlKeyLocked).not.toContain('data-testid="location-lookup-clear-api-key"');

    // Config-managed missing URL / API key give accurate config guidance instead of asking to type into disabled inputs.
    const lockedEmptyURL = makeLocationLookup({
      provider: 'photon_self_hosted',
      self_hosted_url: '',
      managed_fields: ['self_hosted_url'],
      sources: {
        enabled: { source: 'default', locked: false, managed_by_config: false },
        provider: { source: 'db', locked: false, managed_by_config: false },
        self_hosted_url: { source: 'env', locked: true, managed_by_config: true },
        api_key: { source: 'default', locked: false, managed_by_config: false },
      },
    });
    const lockedURLHint = getLocationLookupTestDisabledReason(
      lockedEmptyURL,
      createLocationLookupDraft(lockedEmptyURL),
      true,
    );
    expect(lockedURLHint).toContain('managed by config');
    expect(lockedURLHint).toContain('OUTPOST_LOCATION_LOOKUP_SELF_HOSTED_URL');

    const lockedProviderEmptyKey = makeLocationLookup({
      provider: 'google_places',
      api_key_set: false,
      managed_fields: ['provider'],
      sources: {
        enabled: { source: 'default', locked: false, managed_by_config: false },
        provider: { source: 'toml', locked: true, managed_by_config: true },
        self_hosted_url: { source: 'default', locked: false, managed_by_config: false },
        api_key: { source: 'default', locked: false, managed_by_config: false },
      },
    });
    const lockedKeyHint = getLocationLookupTestDisabledReason(
      lockedProviderEmptyKey,
      createLocationLookupDraft(lockedProviderEmptyKey),
      true,
    );
    expect(lockedKeyHint).toContain('managed by config');
    expect(lockedKeyHint).toContain('OUTPOST_LOCATION_LOOKUP_API_KEY');

    // Patch omits locked fields even if draft somehow differs.
    const attemptedDraft = {
      ...createLocationLookupDraft(lockedKeyProvider),
      enabled: false,
      provider: 'mapbox' as const,
      apiKey: 'should-not-be-sent',
    };
    expect(buildLocationLookupPatch(lockedKeyProvider, attemptedDraft)).toEqual({
      enabled: false,
    });
  });

  it('disables Test lookup with clear guidance when external lookups are off or required URL/key is missing, and renders pass/fail/private-origin feedback', () => {
    // 1. Top-level external_lookups.enabled is Off -> Test lookup button disabled + clear notice.
    const externalOffHtml = renderGeneral(
      [makeSetting('instance.name', 'Outpost'), makeSetting('external_lookups.enabled', false)],
      makeLocationLookup({ enabled: false, provider: 'photon_public' }),
    );
    expect(externalOffHtml).toMatch(
      /disabled=""[^>]*data-testid="location-lookup-test-button"|data-testid="location-lookup-test-button"[^>]*disabled=""/,
    );
    expect(externalOffHtml).toContain('data-testid="location-lookup-test-disabled-reason"');
    expect(externalOffHtml).toContain('Optional external lookups are turned off above');

    // 2. Self-hosted Photon without URL -> disabled + clear message.
    const missingURLSettings = makeLocationLookup({
      provider: 'photon_self_hosted',
      self_hosted_url: '',
    });
    expect(
      getLocationLookupTestDisabledReason(
        missingURLSettings,
        createLocationLookupDraft(missingURLSettings),
        true,
      ),
    ).toContain('self-hosted Photon URL');

    // 3. Google Places / Mapbox without key -> disabled + clear message; with typed key -> enabled.
    const missingKeySettings = makeLocationLookup({
      provider: 'google_places',
      api_key_set: false,
    });
    const missingKeyDraft = createLocationLookupDraft(missingKeySettings);
    expect(
      getLocationLookupTestDisabledReason(missingKeySettings, missingKeyDraft, true),
    ).toContain('API key');
    expect(
      getLocationLookupTestDisabledReason(
        missingKeySettings,
        { ...missingKeyDraft, apiKey: 'AIzaTest' },
        true,
      ),
    ).toBeNull();
    expect(buildLocationLookupTestRequest({ ...missingKeyDraft, apiKey: 'AIzaTest' })).toEqual({
      provider: 'google_places',
      api_key: 'AIzaTest',
    });

    // Saved key for google_places does NOT unlock testing mapbox without a new Mapbox token.
    const savedGoogle = makeLocationLookup({ provider: 'google_places', api_key_set: true });
    const switchedToMapbox = {
      ...createLocationLookupDraft(savedGoogle),
      provider: 'mapbox' as const,
    };
    expect(getLocationLookupTestDisabledReason(savedGoogle, switchedToMapbox, true)).toContain(
      'Mapbox access token',
    );

    // Validation catches missing URL/key on save when enabling.
    expect(
      validateLocationLookupDraft(missingURLSettings, {
        ...createLocationLookupDraft(missingURLSettings),
        enabled: true,
      }),
    ).toContain('self-hosted Photon URL');
    expect(
      validateLocationLookupDraft(missingKeySettings, { ...missingKeyDraft, enabled: true }),
    ).toContain('API key');

    // 4. Test lookup pass banner.
    const passHtml = renderToStaticMarkup(
      <LocationLookupTestResultBanner
        result={{
          ok: true,
          provider: 'photon_self_hosted',
          latency_ms: 42,
          result_count: 3,
          sample_location: 'Seattle, Washington, United States',
          private_origin_blocked: false,
        }}
      />,
    );
    expect(passHtml).toContain('data-testid="location-lookup-test-result"');
    expect(passHtml).toContain('role="status"');
    expect(passHtml).toContain('data-tone="ok"');
    expect(passHtml).toContain('42 ms');
    expect(passHtml).toContain('3 results');
    expect(passHtml).toContain('Seattle, Washington, United States');

    // 5. Test lookup fail banner + private_origin_blocked link to Connected accounts.
    const failBlockedHtml = renderToStaticMarkup(
      <LocationLookupTestResultBanner
        result={{
          ok: false,
          provider: 'photon_self_hosted',
          latency_ms: 9,
          result_count: 0,
          host: 'photon',
          private_origin: 'http://photon:2322',
          private_origin_blocked: true,
          error_code: 'private_origin_blocked',
          error:
            'This private or Docker origin (http://photon:2322) is blocked by the outbound policy.',
        }}
      />,
    );
    expect(failBlockedHtml).toContain('data-testid="location-lookup-test-result"');
    expect(failBlockedHtml).toContain('role="alert"');
    expect(failBlockedHtml).toContain('data-tone="err"');
    expect(failBlockedHtml).toContain('data-testid="location-lookup-private-origin-guidance"');
    expect(failBlockedHtml).toContain('http://photon:2322');
    expect(failBlockedHtml).toContain('href="/admin/connected-accounts"');
  });

  it('handles Step-up Re-authentication cleanly on save and Test lookup, and syncs UI state immediately on Disable optional external calls', async () => {
    const queryClient = new QueryClient();
    const initial = makeLocationLookup({ enabled: false, provider: 'photon_public' });
    queryClient.setQueryData(adminLocationLookupKey('admin-1'), initial);
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    // Step-up dismissed on save: mutation callback never executes, returns undefined, cache untouched.
    const dismissedStepUp = vi.fn(async (_fn: () => Promise<void>) => {
      // Simulate user dismissing StepUpPrompt without completing verification.
    });
    const patchFn = vi.fn(async () =>
      makeLocationLookup({ enabled: true, provider: 'photon_public' }),
    );
    const dismissedResult = await saveLocationLookupWithStepUp({
      queryClient,
      userID: 'admin-1',
      stepUp: dismissedStepUp,
      patch: { enabled: true },
      sendPatch: patchFn,
    });
    expect(dismissedStepUp).toHaveBeenCalledTimes(1);
    expect(patchFn).not.toHaveBeenCalled();
    expect(dismissedResult).toBeUndefined();
    expect(queryClient.getQueryData(adminLocationLookupKey('admin-1'))).toEqual(initial);

    // Step-up completed on save: sends patch, updates location-lookup cache, invalidates general & capabilities.
    const approvedStepUp = vi.fn(async (fn: () => Promise<void>) => {
      await fn();
    });
    const saved = await saveLocationLookupWithStepUp({
      queryClient,
      userID: 'admin-1',
      stepUp: approvedStepUp,
      patch: { enabled: true },
      sendPatch: patchFn,
    });
    expect(approvedStepUp).toHaveBeenCalledTimes(1);
    expect(patchFn).toHaveBeenCalledWith({ enabled: true });
    expect(saved?.enabled).toBe(true);
    expect(
      queryClient.getQueryData<LocationLookupSettingsView>(adminLocationLookupKey('admin-1'))
        ?.enabled,
    ).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['admin', 'general', 'admin-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['capabilities'] });

    // Step-up on Test lookup: returns result when verified, undefined when dismissed.
    const probeFn = vi.fn(async () => ({
      ok: true,
      provider: 'photon_public' as const,
      latency_ms: 25,
      result_count: 1,
      sample_location: 'Seattle, WA',
      private_origin_blocked: false,
    }));
    const dismissedTest = await runLocationLookupTestWithStepUp({
      stepUp: dismissedStepUp,
      request: { provider: 'photon_public' },
      sendTest: probeFn,
    });
    expect(dismissedTest).toBeUndefined();
    expect(probeFn).not.toHaveBeenCalled();

    const okTest = await runLocationLookupTestWithStepUp({
      stepUp: approvedStepUp,
      request: { provider: 'photon_public' },
      sendTest: probeFn,
    });
    expect(probeFn).toHaveBeenCalledWith({ provider: 'photon_public' });
    expect(okTest?.ok).toBe(true);

    // One-click "Disable optional external calls" immediately turns off outside location lookup in cached UI state.
    await syncLocationLookupDisabled(queryClient, 'admin-1');
    const synced = queryClient.getQueryData<LocationLookupSettingsView>(
      adminLocationLookupKey('admin-1'),
    );
    expect(synced?.enabled).toBe(false);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: adminLocationLookupKey('admin-1') });

    // Re-rendering General against the updated cache reflects the immediate Off state.
    queryClient.setQueryData(['admin', 'general', 'admin-1'], {
      settings: [
        makeSetting('instance.name', 'Outpost'),
        makeSetting('external_lookups.enabled', false),
        makeSetting('location_lookup.enabled', false),
      ],
    });
    queryClient.setQueryData(['admin', 'mobile-push', 'admin-1'], {
      status: 'disabled',
      managed_by_config: false,
      locked: false,
      contact_email: '',
      contact_email_locked: false,
      using_custom_relay: false,
      notices: [],
    });
    const afterDisableHtml = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <General userID="admin-1" />
      </QueryClientProvider>,
    );
    expect(afterDisableHtml).toContain(
      'Off. Calendar only suggests local Contacts addresses and past events.',
    );
    expect(afterDisableHtml).toMatch(
      /data-testid="location-lookup-switch"[^>]*aria-checked="false"/,
    );
    expect(afterDisableHtml).not.toMatch(/data-testid="location-lookup-switch"[^>]*\schecked=""/);
  });

  it('exercises interactive switch immediate-save, unsaved-enable staging + Disable-all draft reset, stale Test-lookup race guard, key-removal warning, and aria-invalid field errors', async () => {
    const queryClient = new QueryClient();
    const renderController = (
      controller: ReturnType<typeof createLocationLookupController>,
      externalLookupsEnabled = true,
    ) =>
      renderToStaticMarkup(
        <QueryClientProvider client={queryClient}>
          <dl>
            <LocationLookupSection
              userID="admin-1"
              externalLookupsEnabled={externalLookupsEnabled}
              controller={controller}
            />
          </dl>
        </QueryClientProvider>,
      );

    // 1. Toggle On saves immediately via Step-up when provider config is ready (photon_public);
    //    Toggle Off saves immediately via Step-up, and reverts cleanly if Step-up is dismissed.
    const toasts: string[] = [];
    const approvedStepUp = vi.fn(async (fn: () => Promise<void>) => {
      await fn();
    });
    const sendPatch = vi.fn(async (body: components['schemas']['LocationLookupPatch']) =>
      makeLocationLookup({ enabled: Boolean(body.enabled), provider: 'photon_public' }),
    );
    const readyController = createLocationLookupController(
      makeLocationLookup({ enabled: false, provider: 'photon_public' }),
      true,
      {
        queryClient,
        userID: 'admin-1',
        stepUp: approvedStepUp,
        sendPatch,
        onToast: (m) => toasts.push(m),
      },
    );

    await readyController.toggleEnabled(true);
    expect(sendPatch).toHaveBeenCalledWith({ enabled: true });
    expect(readyController.getState().settings.enabled).toBe(true);
    expect(readyController.getState().draft.enabled).toBe(true);
    expect(readyController.getState().unsavedEnablePending).toBe(false);
    expect(toasts).toContain('Outside location lookup is on');

    await readyController.toggleEnabled(false);
    expect(sendPatch).toHaveBeenLastCalledWith({ enabled: false });
    expect(readyController.getState().settings.enabled).toBe(false);
    expect(readyController.getState().draft.enabled).toBe(false);
    expect(toasts).toContain('Outside location lookup is off');

    // Step-up dismissed while toggling Off from On reverts switch back to On cleanly.
    const dismissedStepUp = vi.fn(async () => {});
    const dismissOffController = createLocationLookupController(
      makeLocationLookup({ enabled: true, provider: 'photon_public' }),
      true,
      { queryClient, userID: 'admin-1', stepUp: dismissedStepUp, sendPatch },
    );
    await dismissOffController.toggleEnabled(false);
    expect(dismissOffController.getState().draft.enabled).toBe(true);
    expect(dismissOffController.getState().saveError).toBeNull();

    // 2. Toggle On when required URL/key is missing keeps clearly marked unsaved state,
    //    inline submit validation sets aria-invalid + aria-describedby, and Disable-all resets draft.enabled even when server was already false.
    const missingURLPatch = vi.fn();
    const stagedController = createLocationLookupController(
      makeLocationLookup({ enabled: false, provider: 'photon_self_hosted', self_hosted_url: '' }),
      true,
      { queryClient, userID: 'admin-1', stepUp: approvedStepUp, sendPatch: missingURLPatch },
    );
    await stagedController.toggleEnabled(true);
    expect(missingURLPatch).not.toHaveBeenCalled();
    expect(stagedController.getState().draft.enabled).toBe(true);
    expect(stagedController.getState().unsavedEnablePending).toBe(true);

    const stagedHtml = renderController(stagedController);
    expect(stagedHtml).toContain('data-testid="location-lookup-unsaved-enable-note"');
    expect(stagedHtml).toMatch(/data-testid="location-lookup-switch"[^>]*checked=""/);

    // Clicking Save with empty URL ties inline validation error to the URL input.
    await stagedController.submitSave();
    expect(stagedController.getState().fieldError?.field).toBe('self_hosted_url');
    const urlErrorHtml = renderController(stagedController);
    expect(urlErrorHtml).toContain('data-testid="location-lookup-url-error"');
    expect(urlErrorHtml).toMatch(
      /aria-invalid="true"[^>]*data-testid="location-lookup-self-hosted-url"|data-testid="location-lookup-self-hosted-url"[^>]*aria-invalid="true"/,
    );

    // "Disable optional external calls" resets draft.enabled back to false even though server was already false.
    stagedController.resetAfterDisableAll();
    expect(stagedController.getState().draft.enabled).toBe(false);
    expect(stagedController.getState().unsavedEnablePending).toBe(false);
    expect(stagedController.getState().fieldError).toBeNull();

    // 3. Switching from saved SQLite API-key provider to Photon warns that saving will remove the saved key.
    const savedGoogleController = createLocationLookupController(
      makeLocationLookup({
        enabled: true,
        provider: 'google_places',
        api_key_set: true,
        sources: {
          enabled: { source: 'db', locked: false, managed_by_config: false },
          provider: { source: 'db', locked: false, managed_by_config: false },
          self_hosted_url: { source: 'default', locked: false, managed_by_config: false },
          api_key: { source: 'db', locked: false, managed_by_config: false },
        },
      }),
      true,
      { queryClient, userID: 'admin-1', stepUp: approvedStepUp },
    );
    savedGoogleController.updateDraft({ provider: 'photon_public' });
    const removalWarnHtml = renderController(savedGoogleController);
    expect(removalWarnHtml).toContain('data-testid="location-lookup-key-removal-notice"');
    expect(removalWarnHtml).toContain('Saving will remove your saved');
    expect(removalWarnHtml).toContain('Google Places (New)');

    // 4. Stale in-flight "Test lookup" race guard: editing draft while test #1 is in flight ignores test #1's late response.
    let resolveStaleProbe!: (res: LocationLookupTestResult) => void;
    const staleProbePromise = new Promise<LocationLookupTestResult>((resolve) => {
      resolveStaleProbe = resolve;
    });
    const sendTest = vi
      .fn<() => Promise<LocationLookupTestResult>>()
      .mockReturnValueOnce(staleProbePromise)
      .mockResolvedValueOnce({
        ok: true,
        provider: 'photon_self_hosted',
        latency_ms: 18,
        result_count: 2,
        sample_location: 'Fresh Server Result',
        private_origin_blocked: false,
      });

    const raceController = createLocationLookupController(
      makeLocationLookup({
        enabled: false,
        provider: 'photon_self_hosted',
        self_hosted_url: 'http://old-photon:2322',
      }),
      true,
      { queryClient, userID: 'admin-1', stepUp: approvedStepUp, sendTest },
    );

    const firstProbe = raceController.runTestLookup();
    expect(raceController.getState().testPending).toBe(true);

    // Edit draft before probe #1 completes -> cancels/invalidates probe #1.
    raceController.updateDraft({ selfHostedURL: 'http://new-photon:2322' });
    expect(raceController.getState().testPending).toBe(false);

    // Run probe #2 for the new URL and let it complete.
    await raceController.runTestLookup();
    expect(raceController.getState().testResult?.sample_location).toBe('Fresh Server Result');

    // Now probe #1 resolves late — must NOT overwrite probe #2's result!
    resolveStaleProbe({
      ok: false,
      provider: 'photon_self_hosted',
      latency_ms: 500,
      result_count: 0,
      private_origin_blocked: false,
      error: 'Stale error from old URL',
    });
    await firstProbe;
    expect(raceController.getState().testResult?.sample_location).toBe('Fresh Server Result');
    expect(raceController.getState().testError).toBeNull();
  });
});
