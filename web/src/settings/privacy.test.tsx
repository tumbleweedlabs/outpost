import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { capabilitiesQuery, preferencesQuery } from '../api/queries';
import type { components } from '../api/schema';
import { formatContactFieldValue } from '../contacts/contact-card';
import { BrowserCacheSettings, PrivacySettings, runClearBrowserCacheOnDevice } from './privacy';

function renderPrivacy({
  userEnabled = true,
  instanceAllowed = true,
}: {
  userEnabled?: boolean;
  instanceAllowed?: boolean;
}): string {
  const client = new QueryClient();
  client.setQueryData(preferencesQuery('user-1').queryKey, {
    etag: '"prefs-1"',
    external_lookups_enabled: userEnabled,
  } as components['schemas']['Preferences']);
  client.setQueryData(capabilitiesQuery('user-1').queryKey, {
    capabilities: ['external_lookups_preference'],
    features: {
      external_lookups: instanceAllowed,
      mail: true,
      web_push: true,
      share_links: true,
      ai: false,
      drive_write: true,
      calendar_subscriptions: true,
      soft_quota: false,
    },
  } as unknown as components['schemas']['CapabilityOutputBody']);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <PrivacySettings userID="user-1" />
    </QueryClientProvider>,
  );
}

describe('PrivacySettings', () => {
  it('renders Allow optional external lookups checked by default when allowed', () => {
    const html = renderPrivacy({ userEnabled: true, instanceAllowed: true });
    expect(html).toContain('data-testid="privacy-settings"');
    expect(html).toContain('id="external-lookups"');
    expect(html).toContain('Allow optional external lookups');
    expect(html).toContain('role="switch"');
    expect(html).toContain('checked=""');
    expect(html).not.toContain('Disabled by your Admin');
  });

  it('renders unchecked when the user turns external_lookups_enabled off', () => {
    const html = renderPrivacy({ userEnabled: false, instanceAllowed: true });
    expect(html).toContain('Allow optional external lookups');
    expect(html).not.toContain('checked=""');
    expect(html).not.toContain('disabled=""');
  });

  it('shows Admin-disabled state clearly when features.external_lookups is false', () => {
    const html = renderPrivacy({ userEnabled: true, instanceAllowed: false });
    expect(html).toContain('data-admin-disabled="true"');
    expect(html).toContain('Disabled by your Admin');
    expect(html).toContain('disabled=""');
    expect(html).not.toContain('checked=""');
  });

  it('gates Contact address OpenStreetMap links on externalLookupsAllowed', () => {
    const addressDetail = {
      kind: 'ADR',
      line: 1,
      label: 'Home',
      value: '',
      address: {
        street: '123 Main St',
        city: 'Portland',
        region: 'OR',
        postal: '97201',
        country: 'USA',
      },
    } as components['schemas']['Detail'];

    const enabledMarkup = renderToStaticMarkup(
      <>{formatContactFieldValue(addressDetail, 'Dana', undefined, true).node}</>,
    );
    expect(enabledMarkup).toContain('https://www.openstreetmap.org/search?query=');

    const disabledMarkup = renderToStaticMarkup(
      <>{formatContactFieldValue(addressDetail, 'Dana', undefined, false).node}</>,
    );
    expect(disabledMarkup).not.toContain('openstreetmap.org');
    expect(disabledMarkup).toContain('123 Main St');
  });
});

function renderBrowserCache({
  userEnabled = true,
  instanceAllowed = true,
  isSharedDevice = false,
}: {
  userEnabled?: boolean;
  instanceAllowed?: boolean;
  isSharedDevice?: boolean;
}): string {
  const client = new QueryClient();
  client.setQueryData(preferencesQuery('user-1').queryKey, {
    etag: '"prefs-1"',
    browser_cache_enabled: userEnabled,
    browser_cache_effective: instanceAllowed && userEnabled,
  } as components['schemas']['Preferences']);
  client.setQueryData(capabilitiesQuery('user-1').queryKey, {
    capabilities: ['shared_device_sessions'],
    features: {
      browser_cache: instanceAllowed,
      external_lookups: true,
      mail: true,
      web_push: true,
      share_links: true,
      drive_write: true,
      calendar_subscriptions: true,
      soft_quota: false,
    },
  } as unknown as components['schemas']['CapabilityOutputBody']);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <BrowserCacheSettings userID="user-1" isSharedDevice={isSharedDevice} />
    </QueryClientProvider>,
  );
}

describe('BrowserCacheSettings', () => {
  it('renders synced browser cache switch and manual Clear browser cache on this device button', () => {
    const html = renderBrowserCache({ userEnabled: true, instanceAllowed: true });
    expect(html).toContain('data-testid="browser-cache-settings"');
    expect(html).toContain('id="browser-cache"');
    expect(html).toContain('Keep a local cache in this browser');
    expect(html).toContain('checked=""');
    expect(html).toContain('id="clear-browser-cache"');
    expect(html).toContain('data-testid="clear-browser-cache-button"');
    expect(html).toContain('Clear browser cache on this device');
  });

  it('shows read-only Admin-disabled state when Instance browser caching is off', () => {
    const html = renderBrowserCache({ userEnabled: true, instanceAllowed: false });
    expect(html).toContain('data-admin-disabled="true"');
    expect(html).toContain('Disabled by your Admin for this Instance.');
    expect(html).toContain('disabled=""');
    expect(html).not.toContain('checked=""');
  });

  it('explains that caching is always off on an active Shared Device Session', () => {
    const html = renderBrowserCache({
      userEnabled: true,
      instanceAllowed: true,
      isSharedDevice: true,
    });
    expect(html).toContain('data-shared-device="true"');
    expect(html).toContain('Off on this shared device session.');
    expect(html).toContain('data-testid="clear-browser-cache-button"');
  });

  it('reports a timeout error without showing a cleared toast when clearDeviceCache times out', async () => {
    const notifyCleared = vi.fn();

    await expect(
      runClearBrowserCacheOnDevice(
        {
          clearDeviceCache: vi.fn().mockResolvedValue({ generation: 1, timedOut: true }),
        },
        notifyCleared,
      ),
    ).rejects.toThrow(/timed out/i);
    expect(notifyCleared).not.toHaveBeenCalled();

    await runClearBrowserCacheOnDevice(
      {
        clearDeviceCache: vi.fn().mockResolvedValue({ generation: 2, timedOut: false }),
      },
      notifyCleared,
    );
    expect(notifyCleared).toHaveBeenCalledWith('Browser cache cleared on this device');

    await expect(runClearBrowserCacheOnDevice(null, notifyCleared)).rejects.toThrow(
      /No active session/i,
    );
  });
});
