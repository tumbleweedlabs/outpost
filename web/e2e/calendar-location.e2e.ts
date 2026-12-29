import { once } from 'node:events';
import { createServer } from 'node:http';
import type { BrowserContext, Page } from '@playwright/test';
import type { components } from '../src/api/schema';
import { admin, expect, post, setPreferences, test } from './instance';

type CalendarEventDocument = components['schemas']['CalendarEventDocument'];

test.describe.configure({ mode: 'parallel' });
test.use({ preSeedAdmin: true, viewport: { width: 1440, height: 900 } });

type PhotonRequestRecord = {
  pathname: string;
  query: string;
  limit: string;
  params: Record<string, string>;
};

type MockPhotonServer = {
  url: string;
  requests: PhotonRequestRecord[];
  close: () => Promise<void>;
};

async function startMockPhotonServer(): Promise<MockPhotonServer> {
  const requests: PhotonRequestRecord[] = [];
  const server = createServer((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || parsed.pathname !== '/api') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }

    const q = parsed.searchParams.get('q') ?? '';
    const limit = parsed.searchParams.get('limit') ?? '';
    requests.push({
      pathname: parsed.pathname,
      query: q,
      limit,
      params: Object.fromEntries(parsed.searchParams.entries()),
    });

    const lower = q.toLowerCase();
    const features = [];
    if (lower.includes('tamarind') || lower.includes('seattle') || lower.includes('jackson')) {
      features.push({
        type: 'Feature',
        properties: {
          name: 'Tamarind Tree',
          housenumber: '1036',
          street: 'S Jackson St',
          city: 'Seattle',
          state: 'WA',
          postcode: '98104',
          country: 'USA',
        },
      });
    }
    if (lower.includes('canlis') || lower.includes('aurora')) {
      features.push({
        type: 'Feature',
        properties: {
          name: 'Canlis',
          housenumber: '2576',
          street: 'Aurora Ave N',
          city: 'Seattle',
          state: 'WA',
          postcode: '98109',
          country: 'USA',
        },
      });
    }
    // Always return at least one generic probe result for Admin "Test lookup".
    if (features.length === 0 && q.trim() !== '') {
      features.push({
        type: 'Feature',
        properties: {
          name: 'Pike Place Market',
          housenumber: '85',
          street: 'Pike St',
          city: 'Seattle',
          state: 'WA',
          postcode: '98101',
          country: 'USA',
        },
      });
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'FeatureCollection', features }));
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Mock Photon server did not bind a TCP port');
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    async close() {
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
    },
  };
}

function isoDateOffset(daysFromToday: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + daysFromToday);
  return date.toISOString().slice(0, 10);
}

async function seedLocalAddressAndPastEvent(context: BrowserContext, origin: string) {
  const cal = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  await setPreferences(context, origin, {
    calendar_default_id: cal.id,
    calendar_timezone: 'UTC',
  });

  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Family' });
  await post(context, origin, `/address-books/${book.id}/contacts`, {
    first_name: 'Mom',
    last_name: 'Mercer',
    details: [
      {
        line: -1,
        kind: 'ADR',
        label: 'Home',
        value: '',
        address: {
          street: '742 Evergreen Terrace',
          locality: 'Springfield',
          region: 'IL',
          postal_code: '62704',
        },
      },
    ],
  });

  const pastDay = isoDateOffset(-7);
  await post(context, origin, '/calendar/events', {
    calendar_id: cal.id,
    summary: 'Previous coffee catch-up',
    start: `${pastDay}T10:00:00`,
    end: `${pastDay}T11:00:00`,
    timezone: 'UTC',
    location: 'Victrola Coffee Roasters, 411 15th Ave E',
  });

  return { calendarId: cal.id, bookId: book.id };
}

function waitForCalendarEventCreate(page: Page) {
  return page.waitForResponse(
    (res) =>
      new URL(res.url()).pathname === '/api/v1/calendar/events' &&
      res.request().method() === 'POST' &&
      res.ok(),
  );
}

async function openFullEventEditor(page: Page, targetDay: string) {
  await page.goto(`/calendar?view=week&date=${targetDay}`);
  await expect(page.locator('.calendar-time-scroll')).toBeVisible();
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /New event|Event options/ });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('shows local Contacts ADR (street-only insertion) and past Calendar locations plus Quick-create and Full editor title-to-location chips', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await seedLocalAddressAndPastEvent(context, origin);

  const futureDay = isoDateOffset(14);
  await page.goto(`/calendar?view=day&date=${futureDay}`);
  const dayColumn = page.locator('.calendar-time-column').first();
  await expect(dayColumn).toBeVisible();

  // 1. Open Quick-create by clicking a slot on the day grid.
  const box = (await dayColumn.boundingBox())!;
  await dayColumn.click({
    position: { x: Math.round(box.width / 2), y: Math.round(box.height * (11 / 24)) },
  });

  const quick = page.getByTestId('calendar-quick-create');
  await expect(quick).toBeVisible();

  // Typing a title with a place shows the opt-in chip; dismissing focuses title cleanly and never re-shows for that title.
  const quickTitle = quick.getByLabel('Event title');
  await quickTitle.fill('Lunch at Tamarind Tree');
  const quickChip = quick.getByTestId('calendar-title-location-chip');
  await expect(quickChip).toBeVisible();
  await expect(quickChip).toContainText('Use "Tamarind Tree" as location?');

  await quick.getByTestId('calendar-title-location-dismiss').click();
  await expect(quickChip).toHaveCount(0);
  await expect(quickTitle).toBeFocused();

  // Prove dismissal persists across switching titles and returning to the dismissed title.
  await quickTitle.fill('Coffee @ Victrola');
  await expect(quickChip).toBeVisible();
  await expect(quickChip).toContainText('Use "Victrola" as location?');

  const backToDismissedResponse = page.waitForResponse(
    (res) =>
      res.url().includes('/api/v1/calendar/locations/from-title') && res.url().includes('Tamarind'),
  );
  await quickTitle.fill('Lunch at Tamarind Tree');
  await backToDismissedResponse;
  await expect(quickChip).toHaveCount(0);

  // Expanding Quick-create via "More options" preserves dismissed title suggestions into the Full editor.
  await quick.getByRole('button', { name: 'More options', exact: true }).click();
  await expect(quick).toHaveCount(0);
  const expandedDialog = page.getByRole('dialog', { name: /New event|Event options/ });
  await expect(expandedDialog).toBeVisible();
  await expect(expandedDialog.getByLabel('Event title')).toHaveValue('Lunch at Tamarind Tree');
  await expect(expandedDialog.getByTestId('calendar-title-location-chip')).toHaveCount(0);
  await expandedDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(expandedDialog).toHaveCount(0);

  // Re-open Quick-create: accept chip -> populates Location and immediately opens suggestions.
  await dayColumn.click({
    position: { x: Math.round(box.width / 2), y: Math.round(box.height * (11 / 24)) },
  });
  await expect(quick).toBeVisible();
  await quick.getByLabel('Event title').fill('Coffee @ Victrola');
  await expect(quickChip).toBeVisible();
  await expect(quickChip).toContainText('Use "Victrola" as location?');
  await quick.getByTestId('calendar-title-location-accept').click();

  const quickLocation = quick.getByTestId('calendar-quick-location');
  await expect(quickLocation).toBeFocused();
  await expect(quickLocation).toHaveValue('Victrola');

  const quickDropdown = page.getByTestId('calendar-location-dropdown');
  await expect(quickDropdown).toBeVisible();
  await expect(quickDropdown.getByTestId('calendar-location-option-past_event')).toContainText(
    'Victrola Coffee Roasters, 411 15th Ave E',
  );
  // Outside lookup is Off by default -> zero provider attribution footer.
  await expect(quickDropdown.getByTestId('calendar-location-attribution')).toHaveCount(0);

  // Keyboard navigation picks the past Calendar venue cleanly.
  await quickLocation.press('ArrowDown');
  await quickLocation.press('Enter');
  await expect(quickLocation).toHaveValue('Victrola Coffee Roasters, 411 15th Ave E');
  await expect(quickDropdown).toHaveCount(0);

  // Save Quick-create and confirm Location persisted on the created event.
  const [quickCreateRes] = await Promise.all([
    waitForCalendarEventCreate(page),
    quick.getByRole('button', { name: 'Save', exact: true }).click(),
  ]);
  await expect(quick).toHaveCount(0);

  const quickCreated = (await quickCreateRes.json()) as CalendarEventDocument;
  expect(quickCreated.summary).toBe('Coffee @ Victrola');

  const quickDetailRes = await context.request.get(
    `${origin}/api/v1/calendar/events/${quickCreated.id}`,
  );
  await expect(quickDetailRes).toBeOK();
  const quickDetail = (await quickDetailRes.json()) as CalendarEventDocument;
  expect(quickDetail.location).toBe('Victrola Coffee Roasters, 411 15th Ave E');

  // 2. Full event editor: Contacts ADR shows name/label context in dropdown while inserting street address ONLY.
  const dialog = await openFullEventEditor(page, futureDay);
  const fullLocation = dialog.getByTestId('calendar-event-location');
  await fullLocation.click();

  const dropdown = page.getByTestId('calendar-location-dropdown');
  await expect(dropdown).toBeVisible();
  // Contacts group appears before Past events group.
  const groupSources = await dropdown
    .locator('.calendar-location-group')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-source')));
  expect(groupSources).toEqual(['contact', 'past_event']);

  const contactOption = dropdown.getByTestId('calendar-location-option-contact').first();
  await expect(contactOption).toContainText('742 Evergreen Terrace, Springfield, IL 62704');
  await expect(contactOption).toContainText('Mom Mercer');
  await expect(contactOption).toContainText('Home');
  await expect(dropdown.getByTestId('calendar-location-attribution')).toHaveCount(0);

  await contactOption.click();
  await expect(dropdown).toHaveCount(0);
  await expect(fullLocation).toHaveValue('742 Evergreen Terrace, Springfield, IL 62704');

  // Typing a place-bearing title while Location is non-empty must NEVER show the chip or overwrite Location.
  await dialog.getByLabel('Event title').fill('Dinner at Canlis');
  await expect(dialog.getByTestId('calendar-title-location-chip')).toHaveCount(0);
  await expect(fullLocation).toHaveValue('742 Evergreen Terrace, Springfield, IL 62704');

  const [fullCreateRes] = await Promise.all([
    waitForCalendarEventCreate(page),
    dialog.getByRole('button', { name: 'Save event', exact: true }).click(),
  ]);
  await expect(dialog).toHaveCount(0);

  const fullCreated = (await fullCreateRes.json()) as CalendarEventDocument;
  expect(fullCreated.summary).toBe('Dinner at Canlis');

  const fullDetailRes = await context.request.get(
    `${origin}/api/v1/calendar/events/${fullCreated.id}`,
  );
  await expect(fullDetailRes).toBeOK();
  const fullDetail = (await fullDetailRes.json()) as CalendarEventDocument;
  expect(fullDetail.location).toBe('742 Evergreen Terrace, Springfield, IL 62704');
  expect(fullDetail.icalendar).not.toContain('Mom Mercer');
  expect(fullDetail.icalendar).not.toContain('Home');
});

test('configures self-hosted Photon in Admin Privacy, enforces User external_lookups_enabled ceiling, and respects Disable optional external calls', async ({
  page,
  context,
  origin,
}) => {
  const photon = await startMockPhotonServer();
  try {
    await post(context, origin, '/auth/setup', admin);
    await seedLocalAddressAndPastEvent(context, origin);

    // 1. Configure self-hosted Photon via Admin -> General -> Privacy and verify "Test lookup".
    await page.goto('/admin/general');
    const locationRow = page.getByTestId('location-lookup-row');
    await expect(locationRow).toBeVisible();

    await locationRow.getByTestId('location-lookup-provider').selectOption('photon_self_hosted');
    await locationRow.getByTestId('location-lookup-self-hosted-url').fill(photon.url);

    // Run "Test lookup" against the real local Node HTTP Photon server before enabling.
    await locationRow.getByTestId('location-lookup-test-button').click();
    const testBanner = locationRow.getByTestId('location-lookup-test-result');
    await expect(testBanner).toBeVisible();
    await expect(testBanner).toHaveAttribute('data-tone', 'ok');

    // Toggle Outside location lookup ON (auto-saves once valid provider + URL are filled).
    await locationRow.getByTestId('location-lookup-switch').check();
    await expect(locationRow).toContainText('On (Photon (Self-hosted URL))');

    // 2. Open Calendar editor: accept title chip -> outside Photon result + attribution appear.
    const futureDay = isoDateOffset(14);
    const dialog = await openFullEventEditor(page, futureDay);
    await dialog.getByLabel('Event title').fill('Lunch at Tamarind Tree');
    const chip = dialog.getByTestId('calendar-title-location-chip');
    await expect(chip).toContainText('Use "Tamarind Tree" as location?');
    await dialog.getByTestId('calendar-title-location-accept').click();

    const dropdown = page.getByTestId('calendar-location-dropdown');
    await expect(dropdown).toBeVisible();
    const outsideOption = dropdown.getByTestId('calendar-location-option-outside').first();
    await expect(outsideOption).toContainText('Tamarind Tree');
    await expect(outsideOption).toContainText('1036 S Jackson St, Seattle, WA 98104');

    const attribution = dropdown.getByTestId('calendar-location-attribution');
    await expect(attribution).toBeVisible();
    await expect(attribution).toHaveText('Suggestions from Photon');

    // Verify Photon only received typed text (q + limit) and zero coordinates.
    const tamarindReq = photon.requests.find((r) => r.query.toLowerCase().includes('tamarind'));
    expect(tamarindReq).toBeDefined();
    expect(tamarindReq!.params.lat).toBeUndefined();
    expect(tamarindReq!.params.lon).toBeUndefined();

    await outsideOption.click();
    await expect(dialog.getByTestId('calendar-event-location')).toHaveValue(
      'Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104, USA',
    );
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toHaveCount(0);

    // 3. Turn User external_lookups_enabled OFF -> local-only dropdown, zero attribution, zero new Photon calls.
    await page.goto('/settings/security');
    const privacySection = page.getByTestId('privacy-settings');
    await expect(privacySection).toBeVisible();
    const userSwitch = privacySection.getByRole('switch', {
      name: /Allow optional external lookups/,
    });
    await expect(userSwitch).toBeChecked();
    await userSwitch.click();
    await expect(userSwitch).not.toBeChecked();

    const photonCountBeforeOptOut = photon.requests.length;
    const optOutDialog = await openFullEventEditor(page, futureDay);
    const optOutLocation = optOutDialog.getByTestId('calendar-event-location');
    await optOutLocation.fill('Victrola');

    const optOutDropdown = page.getByTestId('calendar-location-dropdown');
    await expect(optOutDropdown).toBeVisible();
    await expect(optOutDropdown.getByTestId('calendar-location-option-past_event')).toContainText(
      'Victrola Coffee Roasters',
    );
    await expect(optOutDropdown.getByTestId('calendar-location-option-outside')).toHaveCount(0);
    await expect(optOutDropdown.getByTestId('calendar-location-attribution')).toHaveCount(0);
    expect(photon.requests.length).toBe(photonCountBeforeOptOut);
    // Pressing Escape closes the location dropdown without closing the Event dialog.
    await optOutLocation.press('Escape');
    await expect(optOutDropdown).toHaveCount(0);
    await expect(optOutDialog).toBeVisible();
    await optOutDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(optOutDialog).toHaveCount(0);

    // 4. Re-enable User external_lookups_enabled, then click Admin "Disable optional external calls" kill switch.
    await setPreferences(context, origin, { external_lookups_enabled: true });
    await page.goto('/admin/general');
    const disableAllBtn = page.getByRole('button', { name: 'Disable optional external calls' });
    await expect(disableAllBtn).toBeEnabled();
    await disableAllBtn.click();
    await expect(page.getByTestId('location-lookup-row')).toContainText('Off.');

    const photonCountAfterKill = photon.requests.length;
    const afterKillDialog = await openFullEventEditor(page, futureDay);
    await afterKillDialog.getByTestId('calendar-event-location').fill('Victrola');
    const afterKillDropdown = page.getByTestId('calendar-location-dropdown');
    await expect(afterKillDropdown).toBeVisible();
    await expect(afterKillDropdown.getByTestId('calendar-location-option-outside')).toHaveCount(0);
    await expect(afterKillDropdown.getByTestId('calendar-location-attribution')).toHaveCount(0);
    expect(photon.requests.length).toBe(photonCountAfterKill);
  } finally {
    await photon.close();
  }
});

test('supports two-step Google Places and Mapbox session-token retrieve and provider attribution', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const cal = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  await setPreferences(context, origin, { calendar_default_id: cal.id, calendar_timezone: 'UTC' });

  const seenTokens: string[] = [];
  const retrievePayloads: { provider: string; place_id: string; session_token?: string }[] = [];
  let activeProvider: 'google_places' | 'mapbox' = 'google_places';

  await page.route('**/api/v1/calendar/locations/suggestions**', async (route) => {
    const url = new URL(route.request().url());
    const q = url.searchParams.get('q') ?? '';
    const token = url.searchParams.get('session_token') ?? '';
    if (q.trim() !== '') seenTokens.push(token);

    if (activeProvider === 'google_places') {
      await route.fulfill({
        json: {
          items: q.trim()
            ? [
                {
                  source: 'outside',
                  value: 'Tamarind Tree',
                  label: 'Tamarind Tree',
                  subtitle: '1036 S Jackson St, Seattle, WA',
                  retrieve: {
                    provider: 'google_places',
                    place_id: 'ChIJ_google_tamarind',
                    session_token: token,
                  },
                },
              ]
            : [],
          outside_enabled: true,
          provider_attribution: { provider: 'google_places', label: 'Suggestions from Google' },
        },
      });
      return;
    }

    await route.fulfill({
      json: {
        items: q.trim()
          ? [
              {
                source: 'outside',
                value: 'Victrola Coffee',
                label: 'Victrola Coffee',
                subtitle: '411 15th Ave E, Seattle, WA',
                retrieve: {
                  provider: 'mapbox',
                  place_id: 'dXJuOm1ieHBvaTp2aWN0cm9sYQ',
                  session_token: token,
                },
              },
            ]
          : [],
        outside_enabled: true,
        provider_attribution: { provider: 'mapbox', label: 'Suggestions from Mapbox' },
      },
    });
  });

  let releaseGoogleRetrieve!: () => void;
  const googleRetrieveGate = new Promise<void>((resolve) => {
    releaseGoogleRetrieve = resolve;
  });

  await page.route('**/api/v1/calendar/locations/retrieve', async (route) => {
    const body = route.request().postDataJSON() as {
      provider: string;
      place_id: string;
      session_token?: string;
    };
    retrievePayloads.push(body);
    if (body.provider === 'google_places') {
      await googleRetrieveGate;
      await route.fulfill({
        json: {
          value: 'Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104',
          label: 'Tamarind Tree',
          subtitle: '1036 S Jackson St, Seattle, WA 98104',
          provider_attribution: { provider: 'google_places', label: 'Suggestions from Google' },
        },
      });
      return;
    }
    await route.fulfill({
      json: {
        value: 'Victrola Coffee, 411 15th Ave E, Seattle, WA 98112',
        label: 'Victrola Coffee',
        subtitle: '411 15th Ave E, Seattle, WA 98112',
        provider_attribution: { provider: 'mapbox', label: 'Suggestions from Mapbox' },
      },
    });
  });

  const dialog = await openFullEventEditor(page, isoDateOffset(14));
  const locInput = dialog.getByTestId('calendar-event-location');

  // Type across multiple queries in one session -> same UUID session_token held steady.
  await locInput.fill('Tam');
  const dropdown = page.getByTestId('calendar-location-dropdown');
  await expect(dropdown).toBeVisible();
  await expect(dropdown.getByTestId('calendar-location-attribution')).toHaveText(
    'Suggestions from Google',
  );

  await locInput.fill('Tamarind');
  await expect(dropdown.getByTestId('calendar-location-option-outside')).toContainText(
    'Tamarind Tree',
  );
  await expect.poll(() => seenTokens.length).toBeGreaterThanOrEqual(2);

  const firstSessionToken = seenTokens[0]!;
  expect(firstSessionToken).toMatch(/^[A-Za-z0-9_-]{8,36}$/);
  expect(seenTokens.every((t) => t === firstSessionToken)).toBe(true);

  // Pick Google Places option while retrieve is in flight:
  // 1) Immediate display value populates right away (never stuck on "Tam" or "Tamarind")
  // 2) Blurring away during retrieve keeps the picked place and still upgrades cleanly once retrieve finishes.
  await dropdown.getByTestId('calendar-location-option-outside').click();
  await expect(locInput).toHaveValue('Tamarind Tree');
  await dialog.getByLabel('Event title').focus();
  await expect(locInput).toHaveValue('Tamarind Tree');

  releaseGoogleRetrieve();
  await expect(locInput).toHaveValue('Tamarind Tree, 1036 S Jackson St, Seattle, WA 98104');
  expect(retrievePayloads[0]).toEqual({
    provider: 'google_places',
    place_id: 'ChIJ_google_tamarind',
    session_token: firstSessionToken,
  });

  // Privacy guard: passively refocusing a pre-filled location must NOT trigger a new suggestions query.
  const tokensBeforeRefocus = seenTokens.length;
  await locInput.focus();
  await expect(dropdown).toHaveCount(0);
  expect(seenTokens.length).toBe(tokensBeforeRefocus);

  // Switch stub to Mapbox and start a new search -> session_token must have rotated!
  activeProvider = 'mapbox';
  const beforeMapboxCount = seenTokens.length;
  await locInput.fill('Victrola');
  await expect(dropdown).toBeVisible();
  await expect(dropdown.getByTestId('calendar-location-attribution')).toHaveText(
    'Suggestions from Mapbox',
  );
  await expect.poll(() => seenTokens.length).toBeGreaterThan(beforeMapboxCount);

  const secondSessionToken = seenTokens.at(-1)!;
  expect(secondSessionToken).toMatch(/^[A-Za-z0-9_-]{8,36}$/);
  expect(secondSessionToken).not.toBe(firstSessionToken);

  await dropdown.getByTestId('calendar-location-option-outside').click();
  await expect(locInput).toHaveValue('Victrola Coffee, 411 15th Ave E, Seattle, WA 98112');
  expect(retrievePayloads[1]).toEqual({
    provider: 'mapbox',
    place_id: 'dXJuOm1ieHBvaTp2aWN0cm9sYQ',
    session_token: secondSessionToken,
  });
});

test('renders title chip and location dropdown cleanly across Inset, Hybrid, Flat (Light & Dark) and Phone layout', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await seedLocalAddressAndPastEvent(context, origin);

  // Stub outside suggestions with many rows so we also verify the attribution
  // footer stays pinned inside the viewport on both desktop and phone.
  await page.route('**/api/v1/calendar/locations/suggestions**', async (route) => {
    await route.fulfill({
      json: {
        items: [
          {
            source: 'contact',
            value: '742 Evergreen Terrace, Springfield, IL 62704',
            label: '742 Evergreen Terrace, Springfield, IL 62704',
            subtitle: 'Mom Mercer · Home',
            contact_name: 'Mom Mercer',
            address_label: 'Home',
          },
          {
            source: 'past_event',
            value: 'Victrola Coffee Roasters, 411 15th Ave E',
            label: 'Victrola Coffee Roasters, 411 15th Ave E',
          },
          ...Array.from({ length: 8 }, (_, idx) => ({
            source: 'outside' as const,
            value: `Place ${idx + 1}, ${100 + idx} Main St, Seattle, WA`,
            label: `Place ${idx + 1}`,
            subtitle: `${100 + idx} Main St, Seattle, WA`,
          })),
        ],
        outside_enabled: true,
        provider_attribution: { provider: 'photon_public', label: 'Suggestions from Photon' },
      },
    });
  });

  const targetDay = isoDateOffset(14);
  const dialog = await openFullEventEditor(page, targetDay);
  await dialog.getByLabel('Event title').fill('Lunch at Tamarind Tree');
  const chip = dialog.getByTestId('calendar-title-location-chip');
  await expect(chip).toBeVisible();

  const locInput = dialog.getByTestId('calendar-event-location');
  await locInput.click();
  const dropdown = page.getByTestId('calendar-location-dropdown');
  const attribution = dropdown.getByTestId('calendar-location-attribution');
  await expect(dropdown).toBeVisible();
  await expect(attribution).toBeVisible();

  // Check Inset, Hybrid, and Flat in both Light and Dark modes (Full editor).
  const chipRadii = new Set<string>();
  const dropdownBgByMode: Record<'light' | 'dark', Set<string>> = {
    light: new Set(),
    dark: new Set(),
  };

  for (const mode of ['light', 'dark'] as const) {
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      await page.evaluate(
        ([m, s]) => {
          document.documentElement.dataset.mode = m;
          document.documentElement.dataset.surface = s;
        },
        [mode, surface] as const,
      );
      await expect(chip).toBeVisible();
      await expect(dropdown).toBeVisible();
      await expect(attribution).toBeVisible();

      const chipBox = (await chip.boundingBox())!;
      const dropBox = (await dropdown.boundingBox())!;
      const attrBox = (await attribution.boundingBox())!;
      expect(chipBox.width > 80 && chipBox.height >= 24).toBeTruthy();
      expect(dropBox.width >= 200 && dropBox.height >= 40).toBeTruthy();
      expect(dropBox.y + dropBox.height).toBeLessThanOrEqual(900);
      expect(attrBox.y + attrBox.height).toBeLessThanOrEqual(900);

      const styles = await page.evaluate(() => {
        const chipEl = document.querySelector<HTMLElement>(
          '[data-testid="calendar-title-location-chip"]',
        );
        const dropEl = document.querySelector<HTMLElement>(
          '[data-testid="calendar-location-dropdown"]',
        );
        return {
          chipRadius: chipEl ? getComputedStyle(chipEl).borderTopLeftRadius : '',
          dropBg: dropEl ? getComputedStyle(dropEl).backgroundColor : '',
          dropColor: dropEl ? getComputedStyle(dropEl).color : '',
        };
      });
      chipRadii.add(styles.chipRadius);
      expect(styles.dropBg).not.toBe(styles.dropColor);
      dropdownBgByMode[mode].add(styles.dropBg);
    }
  }
  expect(chipRadii.size).toBeGreaterThanOrEqual(2);
  expect([...dropdownBgByMode.light]).not.toEqual([...dropdownBgByMode.dark]);

  // Close Full editor and verify compact Quick-create chip + dropdown across Surface styles & Phone.
  await locInput.press('Escape');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await page.goto(`/calendar?view=day&date=${targetDay}`);
  const dayColumn = page.locator('.calendar-time-column').first();
  await expect(dayColumn).toBeVisible();
  const colBox = (await dayColumn.boundingBox())!;
  await dayColumn.click({
    position: { x: Math.round(colBox.width / 2), y: Math.round(colBox.height * (11 / 24)) },
  });

  const quick = page.getByTestId('calendar-quick-create');
  await expect(quick).toBeVisible();
  await quick.getByLabel('Event title').fill('Lunch at Tamarind Tree');
  const quickChip = quick.getByTestId('calendar-title-location-chip');
  await expect(quickChip).toBeVisible();

  const quickLoc = quick.getByTestId('calendar-quick-location');
  await quickLoc.click();
  await expect(dropdown).toBeVisible();
  await expect(attribution).toBeVisible();
  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    await page.evaluate((s) => {
      document.documentElement.dataset.surface = s;
    }, surface);
    const qDropBox = (await dropdown.boundingBox())!;
    const qAttrBox = (await attribution.boundingBox())!;
    expect(qDropBox.y + qDropBox.height).toBeLessThanOrEqual(900);
    expect(qAttrBox.y + qAttrBox.height).toBeLessThanOrEqual(900);
  }

  // Phone layout (<768px): Quick-create sheet chip and location dropdown stay inside viewport with data-surface="phone".
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
  await expect(quickChip).toBeVisible();
  const phoneChipBox = (await quickChip.boundingBox())!;
  expect(phoneChipBox.x).toBeGreaterThanOrEqual(0);
  expect(phoneChipBox.x + phoneChipBox.width).toBeLessThanOrEqual(390);

  await quickLoc.click();
  await expect(dropdown).toBeVisible();
  await expect(attribution).toBeVisible();
  const phoneDropBox = (await dropdown.boundingBox())!;
  const phoneAttrBox = (await attribution.boundingBox())!;
  expect(phoneDropBox.x).toBeGreaterThanOrEqual(0);
  expect(phoneDropBox.x + phoneDropBox.width).toBeLessThanOrEqual(390);
  expect(phoneDropBox.y + phoneDropBox.height).toBeLessThanOrEqual(844);
  expect(phoneAttrBox.y + phoneAttrBox.height).toBeLessThanOrEqual(844);
});
