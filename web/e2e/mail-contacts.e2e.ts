import type { BrowserContext, Page } from '@playwright/test';
import {
  admin,
  composeRecipients,
  connectLocalBridgeMailAccount,
  expect,
  post,
  test,
} from './instance';

test.use({ preSeedAdmin: true });

type Item = { id: string; etag: string };

async function addContact(
  context: BrowserContext,
  origin: string,
  bookID: string,
  first: string,
  last: string,
  email: string,
) {
  return post<Item>(context, origin, `/address-books/${bookID}/contacts`, {
    first_name: first,
    last_name: last,
    details: [{ line: -1, kind: 'EMAIL', label: '', value: email }],
  });
}

async function discardCompose(page: Page) {
  const sheet = page.getByTestId('compose-sheet');
  await sheet.getByRole('button', { name: 'Discard draft' }).click();
  await expect(sheet).toHaveCount(0);
}

test('adds a sender to Contacts and suggests Contacts before recent correspondents', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const friends = await post<Item>(context, origin, '/address-books', { name: 'Friends' });
  await post(context, origin, '/address-books', { name: 'Work' });
  await addContact(context, origin, friends.id, 'Daniel', 'Contact', 'daniel@corp.example');
  await fakeMail.deliverMessage({
    from: 'Quinn Harper <quinn@harper.example>',
    to: ['Alice <alice@example.test>'],
    subject: 'Trail map',
    body: 'Here is the map.',
    date: '2026-11-20T09:00:00Z',
  });
  await fakeMail.deliverMessage({
    from: 'Dana Reed <dana@corp.example>',
    to: ['alice@example.test'],
    subject: 'Budget',
    body: 'Numbers attached.',
    date: '2026-11-21T09:00:00Z',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });

  await page.goto('/mail');
  await page
    .getByTestId('mail-list-pane')
    .getByRole('button', { name: /Trail map/ })
    .click();
  const reading = page.getByTestId('mail-reading-pane');
  // The message details list everyone; the sender's menu opens the New
  // contact form, filled from the message.
  await reading.getByRole('button', { name: /^to me/ }).click();
  await page
    .getByTestId('mail-message-details')
    .getByRole('button', { name: 'Quinn Harper <quinn@harper.example>', exact: true })
    .click();
  await page.getByRole('menuitem', { name: 'Add to Contacts…' }).click();
  const form = page.getByRole('form', { name: 'New contact' });
  await expect(form.getByLabel('First name')).toHaveValue('Quinn');
  // The details panel and the menu close, so nothing floats over the form.
  await expect(page.getByTestId('mail-message-details')).toHaveCount(0);
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(form.getByLabel('Last name')).toHaveValue('Harper');
  await expect(form.getByLabel('Email', { exact: true }).first()).toHaveValue(
    'quinn@harper.example',
  );
  // Labels start from a default, and blank rows say what they are for.
  await expect(form.getByLabel('Email label').first()).toHaveValue('Home');
  await expect(form.getByLabel('Phone', { exact: true }).first()).toHaveAttribute(
    'placeholder',
    'Phone',
  );
  await expect(form.getByLabel('Phone label').first()).toHaveValue('Mobile');
  await form.getByLabel('Company').fill('Harper Maps');
  await form.getByLabel('Address Book').selectOption({ label: 'Work' });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form).toHaveCount(0);
  const added = page
    .getByTestId('toast')
    .filter({ hasText: 'Added Quinn Harper to Contacts' })
    .last();
  await expect(added).toBeVisible();
  // Mail stays on the message.
  await expect(reading).toContainText('Trail map');

  // The same menu writes to the sender.
  await reading.getByRole('button', { name: /^to me/ }).click();
  await page
    .getByTestId('mail-message-details')
    .getByRole('button', { name: 'Quinn Harper <quinn@harper.example>', exact: true })
    .click();
  await page.getByRole('menuitem', { name: 'Write email' }).click();
  await expect(composeRecipients(page, 'To')).toContainText('quinn@harper.example');
  await discardCompose(page);

  await page.keyboard.press('c');
  const to = page.getByTestId('compose-sheet').getByRole('combobox', { name: 'To', exact: true });
  await to.fill('qu');
  const list = page.getByRole('listbox', { name: 'To suggestions' });
  await expect(list.getByRole('option')).toHaveCount(1);
  await expect(list.getByRole('option').first()).toContainText('Quinn Harper');
  await expect(list.getByRole('option').first()).toContainText('Work');

  // Saved Contacts come first, then people heard from.
  await to.fill('corp');
  await expect(list.getByRole('option')).toHaveCount(2);
  await expect(list.getByRole('option').nth(0)).toContainText('daniel@corp.example');
  await expect(list.getByRole('option').nth(1)).toContainText('dana@corp.example');
  await expect(list.getByRole('option').nth(1)).toContainText('Recent');
  await expect(to).toHaveAttribute('aria-expanded', 'true');
  await expect(list.getByRole('option').nth(0)).toHaveAttribute('aria-selected', 'true');
  await to.press('ArrowDown');
  await expect(list.getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true');
  await to.press('Enter');
  await expect(composeRecipients(page, 'To')).toContainText('dana@corp.example');
  await expect(to).toHaveValue('');

  // A picked address is not suggested again; Escape closes only the list.
  await to.fill('corp');
  await expect(list.getByRole('option')).toHaveCount(1);
  await to.press('Escape');
  await expect(list).toBeHidden();
  await expect(page.getByTestId('compose-sheet')).toBeVisible();
  await discardCompose(page);
});

test('emails a Contact, a Contact Group in Bcc, and Calendar attendees from the composer', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const home = await post<Item>(context, origin, '/address-books', { name: 'Home' });
  const ada = await addContact(context, origin, home.id, 'Ada', 'Lovelace', 'ada@example.test');
  const grace = await addContact(context, origin, home.id, 'Grace', 'Hopper', 'grace@example.test');
  const group = await post<Item>(context, origin, `/address-books/${home.id}/groups`, {
    name: 'Neighbors',
  });
  await expect(
    await context.request.patch(`${origin}/api/v1/contact-groups/${group.id}`, {
      headers: { Origin: origin, 'If-Match': group.etag },
      data: { add_contact_ids: [ada.id, grace.id] },
    }),
  ).toBeOK();

  await page.goto(`/contacts?contact=${ada.id}`);
  await page.getByRole('button', { name: 'ada@example.test', exact: true }).click();
  await expect(composeRecipients(page, 'To')).toContainText('ada@example.test');
  await discardCompose(page);

  await page.getByRole('button', { name: 'More actions for Neighbors' }).click();
  await page.getByRole('menuitem', { name: 'Email group' }).click();
  await expect(composeRecipients(page, 'Bcc')).toContainText('ada@example.test');
  await expect(composeRecipients(page, 'Bcc')).toContainText('grace@example.test');
  await expect(composeRecipients(page, 'To').getByRole('button', { name: /^Remove / })).toHaveCount(
    0,
  );
  await discardCompose(page);

  const calendar = await post<Item>(context, origin, '/calendars', { name: 'Personal' });
  const invite = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Outpost//e2e//EN',
    'BEGIN:VEVENT',
    'UID:mail-contacts-invite@example.test',
    'DTSTAMP:20270101T000000Z',
    'DTSTART:20270314T170000Z',
    'DTEND:20270314T180000Z',
    'SUMMARY:Garden plan',
    'ORGANIZER;CN=Olive Organizer:mailto:olive@example.test',
    'ATTENDEE;CN=Pat:mailto:pat@example.test',
    'ATTENDEE;CN=Lee:mailto:lee@example.test',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  const imported = await context.request.post(`${origin}/api/v1/calendar/imports`, {
    headers: { Origin: origin, 'Idempotency-Key': crypto.randomUUID() },
    data: { calendar_id: calendar.id, icalendar: invite },
  });
  await expect(imported).toBeOK();
  await expect
    .poll(async () => {
      const response = await context.request.get(`${origin}/api/v1/calendar/events`);
      return ((await response.json()) as { items: { summary: string }[] }).items.map(
        ({ summary }) => summary,
      );
    })
    .toContain('Garden plan');

  await page.goto('/calendar?view=agenda&date=2027-03-14');
  await page.getByRole('button', { name: 'Garden plan', exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Garden plan' });
  await expect(details.getByRole('button', { name: 'olive@example.test' })).toBeVisible();
  await details.getByRole('button', { name: 'lee@example.test' }).click();
  await expect(details).toBeHidden();
  await expect(composeRecipients(page, 'To')).toContainText('lee@example.test');
  await discardCompose(page);
});

test('shows recent mail with a Contact on the card, each opening in Mail', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  // Contacts opens on the Address Book the Workspace starts with.
  const books = (await (await context.request.get(origin + '/api/v1/address-books')).json()) as {
    items: Item[];
  };
  const friends = books.items[0]!;
  // A second, malformed email is left out of the search rather than
  // searched as words.
  const quinn = await post<Item>(context, origin, `/address-books/${friends.id}/contacts`, {
    first_name: 'Quinn',
    last_name: 'Harper',
    details: [
      { line: -1, kind: 'EMAIL', label: '', value: 'Quinn@Harper.example' },
      { line: -1, kind: 'EMAIL', label: '', value: 'map' },
    ],
  });
  await addContact(context, origin, friends.id, 'Nobody', 'Writes', 'nobody@quiet.example');
  for (const [from, to, subject, date, cc] of [
    [
      'Quinn Harper <quinn@harper.example>',
      'alice@example.test',
      'Trail map',
      '2026-11-20T09:00:00Z',
    ],
    ['Alice <alice@example.test>', 'quinn@harper.example', 'Re: Trail map', '2026-11-21T09:00:00Z'],
    [
      'Quinn Harper <quinn@harper.example>',
      'alice@example.test',
      'Picnic Saturday',
      '2026-11-22T09:00:00Z',
    ],
    // Only mentions the address, so it is not mail with Quinn.
    [
      'Dana Reed <dana@corp.example>',
      'alice@example.test',
      'Forwarding quinn@harper.example',
      '2026-11-23T09:00:00Z',
    ],
    // Quinn is only copied, which still counts.
    [
      'Dana Reed <dana@corp.example>',
      'alice@example.test',
      'Garden committee',
      '2026-11-24T09:00:00Z',
      'Quinn Harper <quinn@harper.example>',
    ],
  ] as const) {
    await fakeMail.deliverMessage({
      from,
      to: [to],
      subject,
      body: 'Hello.',
      date,
      headers: cc ? { Cc: cc } : undefined,
    });
  }
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });
  // Wait for the mailbox to sync before opening the card.
  await page.goto('/mail');
  await expect(
    page.getByTestId('mail-list-pane').getByRole('button', { name: /Garden committee/ }),
  ).toBeVisible();

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contacts?contact=' + quinn.id);
  const recent = page.getByRole('region', { name: 'Recent mail' });
  await expect(recent.getByRole('link').filter({ hasNotText: 'Show all in Mail' })).toHaveText([
    /^Garden committee/,
    /^Picnic Saturday/,
    /^Re: Trail map/,
    /^Trail map/,
  ]);
  await recent.getByRole('link', { name: /^Re: Trail map/ }).click();
  await expect(page).toHaveURL(/\/mail/);
  await expect(page.getByTestId('mail-reading-pane')).toContainText('Re: Trail map');

  await page.goto('/contacts?contact=' + quinn.id);
  await recent.getByRole('link', { name: 'Show all in Mail' }).click();
  await expect(page).toHaveURL(/\/mail\?q=/);
  await expect(page.getByTestId('header-search-scope')).toContainText('in:mail');
  await expect(page.getByTestId('header-search-filter')).toHaveText(['with:quinn@harper.example']);
  await expect(page.getByTestId('header-search-input')).toHaveValue('');
  // Mail lists the same messages as the card.
  await expect(
    page.getByTestId('mail-list-pane').getByRole('button', { name: /Garden committee/ }),
  ).toBeVisible();
  await expect(
    page.getByTestId('mail-list-pane').getByRole('button', { name: /Forwarding quinn/ }),
  ).toHaveCount(0);

  // Someone with no mail says so.
  await page.goto('/contacts');
  await page
    .locator('.contacts-list-scroll')
    .getByRole('button', { name: 'Nobody Writes' })
    .click();
  await expect(page.getByRole('region', { name: 'Recent mail' })).toContainText(
    'No mail with Nobody Writes yet.',
  );
});

// Valid 1x1 square PNG for testing Outpost Contacts avatars.
const SQUARE_PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('switches between Compact and Comfortable row density and shows Contacts photos with initials fallback via one batched lookup', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const books = (await (await context.request.get(origin + '/api/v1/address-books')).json()) as {
    items: Item[];
  };
  const book = books.items[0]!;

  // Contact with a photo and Contact without a photo.
  const quinn = await post<Item>(context, origin, `/address-books/${book.id}/contacts`, {
    first_name: 'Quinn',
    last_name: 'Harper',
    photo: SQUARE_PNG_DATA_URI,
    details: [{ line: -1, kind: 'EMAIL', label: 'Work', value: 'Quinn@Harper.Example' }],
  });
  await addContact(context, origin, book.id, 'No', 'Photo', 'nophoto@example.test');

  await fakeMail.deliverMessage({
    from: 'Quinn Harper <quinn@harper.example>',
    to: ['alice@example.test'],
    subject: 'Trail map',
    body: 'Map attached.',
    date: '2026-11-25T09:00:00Z',
  });
  await fakeMail.deliverMessage({
    from: 'No Photo <nophoto@example.test>',
    to: ['alice@example.test'],
    subject: 'Lunch note',
    body: 'See you at noon.',
    date: '2026-11-25T10:00:00Z',
  });
  await fakeMail.deliverMessage({
    from: 'Dana Reed <dana@corp.example>',
    to: ['alice@example.test'],
    subject: 'Quarterly update',
    body: 'All on track.',
    date: '2026-11-25T11:00:00Z',
  });

  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  const senderPhotoPayloads: { addresses?: string[]; message_ids?: string[] }[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/v1/mail/sender-photos') && req.method() === 'POST') {
      senderPhotoPayloads.push(
        (req.postDataJSON() as { addresses?: string[]; message_ids?: string[] } | null) ?? {},
      );
    }
  });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const list = listPane.locator('ul.mail-message-list');
  await expect(listPane.getByRole('button', { name: /Trail map/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Lunch note/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Quarterly update/ })).toBeVisible();

  // Default density is Compact: no avatars rendered and no sender-photo lookup fired.
  await expect(list).toHaveAttribute('data-density', 'compact');
  await expect(list.getByTestId('mail-sender-avatar')).toHaveCount(0);
  expect(senderPhotoPayloads).toHaveLength(0);

  // Switch to Comfortable via the Mail Row density menu.
  await listPane.getByTestId('mail-density-menu').click();
  await expect(page.getByRole('menuitemradio', { name: 'Compact' })).toBeChecked();
  const savedComfortable = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH',
  );
  const photosLoaded = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/mail/sender-photos') && r.request().method() === 'POST',
  );
  await page.getByRole('menuitemradio', { name: 'Comfortable' }).click();
  expect((await savedComfortable).ok()).toBe(true);
  expect((await photosLoaded).ok()).toBe(true);

  await expect(list).toHaveAttribute('data-density', 'comfortable');
  // Batched lookup sends all three rows together, never one request per row
  // (a coalesced SSE initial-open invalidation on ['mail', userID] may refetch the same batch).
  expect(senderPhotoPayloads.length).toBeGreaterThanOrEqual(1);
  for (const payload of senderPhotoPayloads) {
    expect(payload.addresses).toEqual([
      'dana@corp.example',
      'nophoto@example.test',
      'quinn@harper.example',
    ]);
  }

  // Quinn renders their Outpost Contact photo; others fall back to coloured initials.
  const quinnAvatar = listPane
    .getByRole('button', { name: /Trail map/ })
    .getByTestId('mail-sender-avatar');
  await expect(quinnAvatar).toHaveAttribute('data-avatar-source', 'contact');
  const quinnImg = quinnAvatar.locator('img');
  await expect(quinnImg).toBeVisible();
  await expect(quinnImg).toHaveAttribute('src', `/api/v1/contacts/${quinn.id}/photo?v=1`);
  await expect
    .poll(() =>
      quinnImg.evaluate(
        (el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0,
      ),
    )
    .toBe(true);

  const noPhotoAvatar = listPane
    .getByRole('button', { name: /Lunch note/ })
    .getByTestId('mail-sender-avatar');
  await expect(noPhotoAvatar).toHaveAttribute('data-avatar-source', 'initials');
  await expect(noPhotoAvatar).toHaveText('NP');

  const danaAvatar = listPane
    .getByRole('button', { name: /Quarterly update/ })
    .getByTestId('mail-sender-avatar');
  await expect(danaAvatar).toHaveAttribute('data-avatar-source', 'initials');
  await expect(danaAvatar).toHaveText('DR');

  // Density persists across reloads and syncs with User Settings → Mail.
  await page.reload();
  await expect(page.getByTestId('mail-list-pane').locator('ul.mail-message-list')).toHaveAttribute(
    'data-density',
    'comfortable',
  );
  await expect(
    page
      .getByTestId('mail-list-pane')
      .getByRole('button', { name: /Trail map/ })
      .getByTestId('mail-sender-avatar'),
  ).toHaveAttribute('data-avatar-source', 'contact');

  await page.getByTestId('mail-settings-link').click();
  const densitySelect = page.getByTestId('mail-density-select');
  await expect(densitySelect).toHaveValue('comfortable');
  const savedCompact = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH',
  );
  await densitySelect.selectOption('compact');
  expect((await savedCompact).ok()).toBe(true);

  await page.getByTestId('nav-mail').click();
  await expect(page.getByTestId('mail-list-pane').locator('ul.mail-message-list')).toHaveAttribute(
    'data-density',
    'compact',
  );
  await expect(page.getByTestId('mail-list-pane').getByTestId('mail-sender-avatar')).toHaveCount(0);
});

test('keeps compose recipient suggestions visible across keystrokes without stale Enter picks and tracks highlight by address', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const friends = await post<Item>(context, origin, '/address-books', { name: 'Friends' });
  await addContact(context, origin, friends.id, 'Daniel', 'Contact', 'daniel@corp.example');
  await addContact(context, origin, friends.id, 'Dana', 'Reed', 'dana@corp.example');
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });

  // Deterministic per-query gates so we can inspect in-flight UI state without sleeps.
  const gates = new Map<
    string,
    {
      markRequested: () => void;
      requested: Promise<void>;
      release: () => void;
      released: Promise<void>;
      overrideItems?: Array<{
        name: string;
        address: string;
        source: 'contact' | 'correspondent';
        address_book?: string;
      }>;
    }
  >();
  function addGate(
    query: string,
    overrideItems?: Array<{
      name: string;
      address: string;
      source: 'contact' | 'correspondent';
      address_book?: string;
    }>,
  ) {
    let markRequested!: () => void;
    let release!: () => void;
    const requested = new Promise<void>((resolve) => {
      markRequested = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gate = { markRequested, requested, release, released, overrideItems };
    gates.set(query, gate);
    return gate;
  }

  const danaGate = addGate('dana');
  const dazGate = addGate('daz');
  const corReorderGate = addGate('cor', [
    { name: 'Dana Reed', address: 'dana@corp.example', source: 'contact', address_book: 'Friends' },
    {
      name: 'Daniel Contact',
      address: 'daniel@corp.example',
      source: 'contact',
      address_book: 'Friends',
    },
  ]);
  const coDisappearGate = addGate('corp', [
    {
      name: 'Daniel Contact',
      address: 'daniel@corp.example',
      source: 'contact',
      address_book: 'Friends',
    },
  ]);

  await page.route('**/api/v1/mail/recipient-suggestions*', async (route) => {
    const q = new URL(route.request().url()).searchParams.get('q') ?? '';
    const gate = gates.get(q);
    if (!gate) {
      await route.continue().catch(() => {});
      return;
    }
    gate.markRequested();
    await gate.released;
    if (gate.overrideItems) {
      await route
        .fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ items: gate.overrideItems }),
        })
        .catch(() => {});
      return;
    }
    await route.continue().catch(() => {});
  });

  try {
    await page.goto('/mail');
    await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
    await page.keyboard.press('c');
    const sheet = page.getByTestId('compose-sheet');
    await expect(sheet).toBeVisible();
    const to = sheet.getByRole('combobox', { name: 'To', exact: true });
    const list = page.getByRole('listbox', { name: 'To suggestions' });

    // 1. Mid-typing filtering & stale-list Enter: narrowing to 'dana' keeps
    // matching Dana visible while dropping non-matching Daniel immediately, and
    // typing a non-matching query ('daz') hides stale items so Enter never adds
    // a stale Contact.
    await to.fill('da');
    await expect(list.getByRole('option')).toHaveCount(2);

    await to.fill('dana');
    await danaGate.requested;
    await expect(list).toBeVisible();
    await expect(list.getByRole('option')).toHaveCount(1);
    await expect(list.getByRole('option').nth(0)).toContainText('dana@corp.example');
    danaGate.release();
    await expect(list.getByRole('option')).toHaveCount(1);

    await to.fill('daz');
    await dazGate.requested;
    await expect(list).toBeHidden();

    await to.press('Enter');
    await expect(composeRecipients(page, 'To')).toContainText('daz');
    await expect(composeRecipients(page, 'To')).not.toContainText('daniel@corp.example');
    await expect(composeRecipients(page, 'To')).not.toContainText('dana@corp.example');
    await expect(to).toHaveValue('');
    await expect(list).toBeHidden();
    dazGate.release();
    // Remove the invalid chip before the next scenario.
    await sheet.getByRole('button', { name: 'Remove daz' }).click();

    // 2. Empty-input guard: clearing the input immediately hides the list.
    await to.fill('co');
    await expect(list.getByRole('option')).toHaveCount(2);
    await to.fill('');
    await expect(list).toBeHidden();

    // 3. Navigate-then-refresh reorder: highlight tracks the email address when
    // fresh results reorder the list while open.
    await to.fill('co');
    await expect(list.getByRole('option')).toHaveCount(2);
    const initialFirst = (await list.getByRole('option').nth(0).textContent()) ?? '';
    const firstIsDaniel = initialFirst.includes('daniel@corp.example');
    const firstItem = firstIsDaniel
      ? {
          name: 'Daniel Contact',
          address: 'daniel@corp.example',
          source: 'contact' as const,
          address_book: 'Friends',
        }
      : {
          name: 'Dana Reed',
          address: 'dana@corp.example',
          source: 'contact' as const,
          address_book: 'Friends',
        };
    const secondItem = firstIsDaniel
      ? {
          name: 'Dana Reed',
          address: 'dana@corp.example',
          source: 'contact' as const,
          address_book: 'Friends',
        }
      : {
          name: 'Daniel Contact',
          address: 'daniel@corp.example',
          source: 'contact' as const,
          address_book: 'Friends',
        };
    // Guarantee the refreshed list flips order so the highlighted item moves 1 -> 0.
    corReorderGate.overrideItems = [secondItem, firstItem];

    await to.fill('cor');
    await corReorderGate.requested;
    await expect(list.getByRole('option')).toHaveCount(2);
    await to.press('ArrowDown');
    await expect(list.getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(list.getByRole('option').nth(1)).toContainText(secondItem.address);

    corReorderGate.release();
    await expect(list.getByRole('option').nth(0)).toContainText(secondItem.address);
    await expect(list.getByRole('option').nth(0)).toHaveAttribute('aria-selected', 'true');
    await to.press('Enter');
    await expect(composeRecipients(page, 'To')).toContainText(secondItem.address);
    await expect(to).toHaveValue('');
    await expect(list).toBeHidden();
    await sheet
      .getByRole('button', {
        name: new RegExp(`^Remove .*${secondItem.address.replace('.', '\\.')}`),
      })
      .click();

    // 4. Highlighted address disappears on refresh: navigation resets so Tab
    // does not pick a different person who shifted into the old slot.
    await to.fill('co');
    await expect(list.getByRole('option')).toHaveCount(2);
    await to.fill('corp');
    await coDisappearGate.requested;
    // Highlight dana@corp.example explicitly, then let 'corp' resolve without it.
    const danaIndex = (await list.getByRole('option').nth(0).textContent())?.includes(
      'dana@corp.example',
    )
      ? 0
      : 1;
    if (danaIndex === 1) {
      await to.press('ArrowDown');
    } else {
      // Navigate down then up to mark navigation on index 0.
      await to.press('ArrowDown');
      await to.press('ArrowUp');
    }
    await expect(list.getByRole('option', { selected: true })).toContainText('dana@corp.example');

    coDisappearGate.release();
    await expect(list.getByRole('option')).toHaveCount(1);
    await expect(list.getByRole('option').nth(0)).toContainText('daniel@corp.example');
    // Highlight resets to the default first row, and navigation resets so Tab does not accept daniel.
    await expect(list.getByRole('option').nth(0)).toHaveAttribute('aria-selected', 'true');
    await to.press('Tab');
    await expect(composeRecipients(page, 'To')).not.toContainText('daniel@corp.example');

    await discardCompose(page);
  } finally {
    for (const gate of gates.values()) {
      gate.release();
    }
    await page.unroute('**/api/v1/mail/recipient-suggestions*');
  }
});

test('keeps Contacts matched by organization or alias visible and highlighted across keystrokes', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const work = await post<Item>(context, origin, '/address-books', { name: 'Work' });
  await post<Item>(context, origin, `/address-books/${work.id}/contacts`, {
    first_name: 'Alex',
    last_name: 'Mercer',
    organization: 'Acme Corp',
    details: [{ line: -1, kind: 'EMAIL', label: '', value: 'alex@example.test' }],
  });
  await post<Item>(context, origin, `/address-books/${work.id}/contacts`, {
    first_name: 'Jane',
    last_name: 'Doe',
    organization: 'Acme Corp',
    details: [
      { line: -1, kind: 'EMAIL', label: '', value: 'jane@example.test' },
      { line: -1, kind: 'NICKNAME', label: '', value: 'Skylark' },
    ],
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });

  const gates = new Map<
    string,
    {
      markRequested: () => void;
      requested: Promise<void>;
      release: () => void;
      released: Promise<void>;
    }
  >();
  function addGate(query: string) {
    let markRequested!: () => void;
    let release!: () => void;
    const requested = new Promise<void>((resolve) => {
      markRequested = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gate = { markRequested, requested, release, released };
    gates.set(query, gate);
    return gate;
  }

  const acmeGate = addGate('acme');
  const skylarkGate = addGate('skylark');

  await page.route('**/api/v1/mail/recipient-suggestions*', async (route) => {
    const q = new URL(route.request().url()).searchParams.get('q') ?? '';
    const gate = gates.get(q);
    if (!gate) {
      await route.continue().catch(() => {});
      return;
    }
    gate.markRequested();
    await gate.released;
    await route.continue().catch(() => {});
  });

  try {
    await page.goto('/mail');
    await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
    await page.keyboard.press('c');
    const sheet = page.getByTestId('compose-sheet');
    await expect(sheet).toBeVisible();
    const to = sheet.getByRole('combobox', { name: 'To', exact: true });
    const list = page.getByRole('listbox', { name: 'To suggestions' });

    // 1. Organization match stays visible and keeps keyboard highlight while 'acme' is in flight.
    await to.fill('acm');
    await expect(list.getByRole('option')).toHaveCount(2);

    const acmeResponse = page.waitForResponse(
      (r) =>
        r.url().includes('/api/v1/mail/recipient-suggestions') &&
        new URL(r.url()).searchParams.get('q') === 'acme',
    );
    await to.fill('acme');
    await acmeGate.requested;
    await expect(list).toBeVisible();
    await expect(list.getByRole('option')).toHaveCount(2);
    await expect(list.getByRole('option').nth(0)).toHaveAttribute('aria-selected', 'true');
    const secondText = (await list.getByRole('option').nth(1).textContent()) ?? '';
    const secondAddress = secondText.includes('jane@example.test')
      ? 'jane@example.test'
      : 'alex@example.test';
    await to.press('ArrowDown');
    await expect(list.getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(list.getByRole('option').nth(1)).toContainText(secondAddress);

    acmeGate.release();
    expect((await acmeResponse).ok()).toBe(true);
    await expect(list.getByRole('option')).toHaveCount(2);
    await expect(list.getByRole('option', { selected: true })).toContainText(secondAddress);

    // 2. Alias/nickname match stays visible and highlighted while 'skylark' is in flight.
    await to.fill('sky');
    await expect(list.getByRole('option')).toHaveCount(1);
    await expect(list.getByRole('option').nth(0)).toContainText('jane@example.test');

    const skylarkResponse = page.waitForResponse(
      (r) =>
        r.url().includes('/api/v1/mail/recipient-suggestions') &&
        new URL(r.url()).searchParams.get('q') === 'skylark',
    );
    await to.fill('skylark');
    await skylarkGate.requested;
    await expect(list).toBeVisible();
    await expect(list.getByRole('option')).toHaveCount(1);
    await expect(list.getByRole('option').nth(0)).toContainText('jane@example.test');
    await expect(list.getByRole('option').nth(0)).toHaveAttribute('aria-selected', 'true');

    skylarkGate.release();
    expect((await skylarkResponse).ok()).toBe(true);
    await to.press('Enter');
    await expect(composeRecipients(page, 'To')).toContainText('jane@example.test');
    await expect(to).toHaveValue('');

    await discardCompose(page);
  } finally {
    for (const gate of gates.values()) {
      gate.release();
    }
    await page.unroute('**/api/v1/mail/recipient-suggestions*');
  }
});
