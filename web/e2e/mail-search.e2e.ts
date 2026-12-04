import { admin, connectLocalBridgeMailAccount, expect, post, setPreferences, test } from './instance';

test('searches Email from the / field with filters and from the Command Palette', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  // Mail is marked read by hand here, so a message that stays open while the
  // searches run is still unread when is:unread looks for it.
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });

  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    subject: 'Quarterly permit renewal',
    body: 'The hazelnut grove permit is due on Friday.',
    flags: ['\\Seen'],
  });
  await fakeMail.deliverMessage({
    from: 'Devon Ortiz <devon@workshop.example>',
    subject: 'Workshop lunch',
    body: 'Bring the permit forms if you have them.',
    flags: ['\\Flagged'],
  });
  await fakeMail.deliverMessage({
    mailbox: 'Trash',
    from: 'Samira Chen <samira@studio.example>',
    subject: 'Old permit draft',
    body: 'Discarded.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  await expect(listPane.getByRole('button', { name: /Quarterly permit renewal/ })).toBeVisible();

  // / focuses the Email search field.
  await page.keyboard.press('/');
  const search = page.getByRole('searchbox', { name: 'Search mail' });
  await expect(search).toBeFocused();

  // Subject and body both match; Trash stays out by default.
  await search.fill('permit');
  const results = page.getByTestId('mail-search-results');
  await expect(results.getByRole('status')).toHaveText('2 matching messages');
  await expect(results.getByRole('button', { name: /Quarterly permit renewal/ })).toBeVisible();
  await expect(results.getByRole('button', { name: /Workshop lunch/ })).toBeVisible();
  await expect(results.getByRole('button', { name: /Old permit draft/ })).toHaveCount(0);
  await expect(results.getByRole('button', { name: /Quarterly permit renewal/ }).locator('mark').first()).toHaveText(/permit/i);

  // Filters add and remove operators in the query, shown as chips rather
  // than as text in the box.
  const filterButton = listPane.getByRole('button', { name: 'Filter', exact: true });
  const chips = page.getByTestId('mail-filter');
  await filterButton.click();
  await chips.getByRole('checkbox', { name: 'Include Trash and Spam' }).check();
  await expect(search).toHaveValue('permit');
  await expect(page).toHaveURL((url) => url.searchParams.get('q') === 'permit in:anywhere');
  await expect(listPane.getByRole('list', { name: 'Filters in use' }).getByRole('button')).toHaveText(['Include Trash and Spam']);
  await expect(results.getByRole('status')).toHaveText('3 matching messages');
  await expect(results.getByRole('button', { name: /Old permit draft/ })).toBeVisible();
  await chips.getByRole('checkbox', { name: 'Include Trash and Spam' }).uncheck();
  await chips.getByRole('checkbox', { name: 'Flagged' }).check();
  await expect(search).toHaveValue('permit');
  await expect(listPane.getByRole('list', { name: 'Filters in use' }).getByRole('button')).toHaveText(['Flagged']);
  await expect(results.getByRole('status')).toHaveText('1 matching message');
  await expect(results.getByRole('button', { name: /Workshop lunch/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(chips).toBeHidden();

  // Operators typed by hand work too, and a result opens in the reading pane.
  await listPane.getByRole('button', { name: 'Remove filter: Flagged' }).click();
  await search.fill('from:samira hazelnut');
  await expect(results.getByRole('status')).toHaveText('1 matching message');
  await results.getByRole('button', { name: /Quarterly permit renewal/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Quarterly permit renewal', exact: true })).toBeVisible();

  // A filter typed by hand becomes a chip. An unread result stays open
  // after reading it takes it out of is:unread.
  await search.fill('is:unread');
  await expect(search).toHaveValue('');
  await expect(listPane.getByRole('list', { name: 'Filters in use' }).getByRole('button')).toHaveText(['Unread']);
  await results.getByRole('button', { name: /Workshop lunch/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Workshop lunch', exact: true })).toBeVisible();
  await readingPane.getByRole('button', { name: 'Mark read', exact: true }).click();
  await expect(listPane.getByRole('status')).toHaveText('No messages here match these filters.');
  await expect(readingPane.getByRole('heading', { name: 'Workshop lunch', exact: true })).toBeVisible();
  await listPane.getByRole('button', { name: 'Remove filter: Unread' }).click();

  // Filters leave quoted phrases alone.
  await search.fill('"is:flagged permit"');
  await filterButton.click();
  await chips.getByRole('checkbox', { name: 'Flagged' }).check();
  await expect(search).toHaveValue('"is:flagged permit"');
  await expect(page).toHaveURL((url) => url.searchParams.get('q') === '"is:flagged permit" is:flagged');
  await chips.getByRole('checkbox', { name: 'Flagged' }).uncheck();
  await expect(search).toHaveValue('"is:flagged permit"');
  await page.keyboard.press('Escape');
  await expect(chips).toBeHidden();

  await search.fill('');
  await expect(results).toHaveCount(0);
  await expect(listPane.getByRole('button', { name: /Workshop lunch/ })).toBeVisible();

  // The Command Palette shows an Email group, and mail: limits it to Email.
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Search and commands' });
  const command = palette.getByRole('combobox');
  const email = palette.getByRole('group', { name: 'Email', exact: true });
  // Opened from Mail, it searches Mail until the scope is removed.
  await palette.getByRole('button', { name: /Searching Mail only/ }).click();
  await command.fill('hazelnut');
  await expect(email.getByRole('option', { name: /Quarterly permit renewal/ })).toBeVisible();
  await command.fill('mail:permit');
  await expect(email.getByRole('option', { name: /Workshop lunch/ })).toBeVisible();
  await expect(palette.getByRole('group', { name: /^(Notes|Drive|Contacts|Calendar)$/ })).toHaveCount(0);
  await email.getByRole('option', { name: /Workshop lunch/ }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/mail' && url.searchParams.get('q') === 'permit');
  await expect(readingPane.getByRole('heading', { name: 'Workshop lunch', exact: true })).toBeVisible();
  await expect(search).toHaveValue('permit');

  // See all in Email carries the query to the Email search.
  await search.fill('');
  await page.keyboard.press('ControlOrMeta+k');
  await command.fill('mail:hazelnut');
  await email.getByRole('option', { name: 'See all in Email' }).click();
  await expect(search).toHaveValue('hazelnut');
  await expect(results.getByRole('status')).toHaveText('1 matching message');
});

test('searches older mail on the server and adds what it finds to the results', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  // Older than the 90-day local copy window, so Outpost keeps only its headers.
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    subject: 'Coast walk',
    // The preview Outpost keeps is the first 200 characters; the word comes after.
    body: `${'We walk the cliff path north from the harbour, past the old fishing huts and the dunes. '.repeat(4)}Meet by the lighthouse at noon.`,
    date: '2025-03-01T09:00:00Z',
  });
  // The Mail page opens the newest message, which downloads it; this one.
  await fakeMail.deliverMessage({
    from: 'Devon Ortiz <devon@workshop.example>',
    subject: 'Harbour lunch',
    body: 'Fish and chips on Friday.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane.getByRole('button', { name: /Coast walk/ })).toBeVisible();

  // The word is only in the part of the body Outpost has not downloaded.
  await page.keyboard.press('/');
  const search = page.getByRole('searchbox', { name: 'Search mail' });
  await search.fill('lighthouse');
  const results = page.getByTestId('mail-search-results');
  await expect(results.getByText('No messages match this search.')).toBeVisible();

  const server = results.getByTestId('mail-remote-search');
  await server.getByRole('button', { name: 'Search older mail on server' }).click();
  await expect(server.getByRole('status')).toHaveText('The server found 1 match. Downloaded 1 older message into Outpost.');
  await expect(results.getByRole('button', { name: /Coast walk/ })).toBeVisible();
  await expect(results.getByText('1 matching message', { exact: true })).toBeVisible();

  // A search the server cannot run says why.
  await search.fill('has:attachment');
  await server.getByRole('button', { name: 'Search older mail on server' }).click();
  await expect(server.getByRole('alert')).toHaveText('Add words, a sender, a recipient, a flag or a date to search the server.');

  // A new search starts with a fresh button.
  await search.fill('lighthouse noon');
  await expect(server.getByRole('button', { name: 'Search older mail on server' })).toBeEnabled();
  await expect(server.getByRole('status')).toBeHidden();
  await expect(server.getByRole('alert')).toHaveCount(0);
});

test('keeps search and filters in one row above the list, with Trash and Spam only while searching', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });
  await fakeMail.deliverMessage({
    from: 'Northwind Billing <billing@northwind.example>',
    subject: 'Your November invoice',
    body: 'The invoice is ready.',
  });
  await fakeMail.deliverMessage({
    from: 'Northwind Billing <billing@northwind.example>',
    subject: 'Your October invoice',
    body: 'Paid, thank you.',
    flags: ['\\Seen'],
  });
  await fakeMail.deliverMessage({
    mailbox: 'Trash',
    from: 'Northwind Billing <billing@northwind.example>',
    subject: 'Old invoice draft',
    body: 'Discarded.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane.getByRole('button', { name: /Your November invoice/ })).toBeVisible();

  // With no filter set, the folder's name, search, Filter, the layouts and
  // Sync share one row, and nothing sits left of the name.
  const header = listPane.locator('.mail-list-header');
  const search = listPane.getByRole('searchbox', { name: 'Search mail' });
  // At rest the box is narrow, so its placeholder is one short word.
  await expect(search).toHaveAttribute('placeholder', 'Search');
  expect(await search.evaluate((input: HTMLInputElement) => input.scrollWidth <= input.clientWidth)).toBe(true);
  const heading = listPane.getByRole('heading', { name: 'Inbox', exact: true });
  await expect(heading).toBeVisible();
  await expect(header.locator('.mail-list-count')).toHaveText('1 unread');
  // Select all takes no room: it waits, unseen, in the rows' checkbox column.
  await page.mouse.move(0, 0);
  await expect(listPane.getByRole('checkbox', { name: 'Select all in view' })).toHaveCSS('opacity', '0');
  await expect(listPane.getByRole('button', { name: 'Unread only' })).toHaveCount(0);
  const filter = listPane.getByRole('button', { name: 'Filter', exact: true });
  const layout = listPane.getByRole('button', { name: 'Reading layout' });
  const sync = listPane.getByRole('button', { name: 'Sync now' });
  const middle = async (locator: typeof search) => {
    const box = await locator.boundingBox();
    expect(box).not.toBeNull();
    return Math.round(box!.y + box!.height / 2);
  };
  const row = await middle(search);
  for (const control of [heading, filter, layout, sync]) {
    expect(Math.abs(await middle(control) - row)).toBeLessThanOrEqual(2);
  }
  const headerBox = (await header.boundingBox())!;
  // The name lines up with the senders below it.
  const sender = listPane.locator('.mail-row-sender').first();
  expect(Math.abs((await heading.boundingBox())!.x - (await sender.boundingBox())!.x)).toBeLessThanOrEqual(2);
  await expect(listPane.getByRole('list', { name: 'Filters in use' })).toHaveCount(0);

  // Clicking into the search widens it over the name, layout and sync.
  const narrow = (await search.boundingBox())!.width;
  await search.click();
  await expect(heading).toBeHidden();
  await expect(layout).toBeHidden();
  await expect(filter).toBeVisible();
  expect((await search.boundingBox())!.width).toBeGreaterThan(narrow + 100);
  // Empty, it folds away again when focus leaves it.
  await page.keyboard.press('Escape');
  await expect(heading).toBeVisible();
  await expect(sync).toBeVisible();

  // The layout button names itself on hover.
  await layout.hover();
  await expect(page.locator('.ui-tooltip')).toHaveText('Reading layout');

  // Outside a search, Filter offers Unread, Flagged and Has attachment, but no Trash and Spam.
  await filter.click();
  const filters = page.getByTestId('mail-filter');
  await expect(filters.getByRole('checkbox')).toHaveCount(3);
  await expect(filters.getByRole('checkbox', { name: 'Unread' })).toBeVisible();
  await expect(filters.getByRole('checkbox', { name: 'Flagged' })).toBeVisible();
  await expect(filters.getByRole('checkbox', { name: 'Has attachment' })).toBeVisible();
  await expect(filters.getByRole('checkbox', { name: 'Include Trash and Spam' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(filters).toBeHidden();

  // Unread from Filter shows only as a removable chip under the header, the
  // Filter button shows it is on, and the result count stays in view. The
  // list stays the Inbox: its name and count stay, rows leave out their
  // folder, and today's mail keeps its time.
  await expect(filter).not.toHaveAttribute('data-active');
  await filter.click();
  await filters.getByRole('checkbox', { name: 'Unread' }).check();
  await page.keyboard.press('Escape');
  await expect(search).toHaveValue('');
  await expect(filter).toHaveAttribute('data-active');
  const inUse = listPane.getByRole('list', { name: 'Filters in use' });
  await expect(inUse.getByRole('button')).toHaveText(['Unread']);
  const results = page.getByTestId('mail-search-results');
  await expect(results.getByRole('status')).toHaveText('1 matching message');
  await expect(heading).toBeVisible();
  await expect(header.locator('.mail-list-count')).toHaveText('1 unread');
  await expect(results.locator('.mail-search-folder')).toHaveCount(0);
  await expect(results.locator('.mail-message-row time').first()).toHaveText(/\d:\d\d/);
  await expect(results.getByRole('status')).toBeInViewport();
  expect((await inUse.boundingBox())!.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height - 1);
  await expect(results.getByRole('button', { name: /Your November invoice/ })).toBeVisible();
  await inUse.getByRole('button', { name: 'Remove filter: Unread' }).click();
  await expect(search).toHaveValue('');
  await expect(inUse).toHaveCount(0);
  await expect(filter).not.toHaveAttribute('data-active');
  await expect(results).toHaveCount(0);

  // The search has exactly one clear button.
  await search.fill('invoice');
  await expect(results.getByRole('status')).toHaveText('2 matching messages');
  await expect(listPane.getByRole('button', { name: 'Clear search' })).toHaveCount(1);

  // While searching, Trash and Spam are a choice, and a set filter shows as a chip.
  await filter.click();
  await filters.getByRole('checkbox', { name: 'Include Trash and Spam' }).check();
  await expect(results.getByRole('status')).toHaveText('3 matching messages');
  await page.keyboard.press('Escape');
  await expect(inUse.getByRole('button')).toHaveText(['Include Trash and Spam']);
  await expect(search).toHaveValue('invoice');
  await inUse.getByRole('button', { name: 'Remove filter: Include Trash and Spam' }).click();
  await expect(search).toHaveValue('invoice');
  await expect(inUse).toHaveCount(0);
  await expect(results.getByRole('status')).toHaveText('2 matching messages');

  // Each hit's folder lines up with the subject above it.
  const hit = results.locator('.mail-message-row').first();
  const subjectX = (await hit.locator('.mail-row-subject').boundingBox())!.x;
  expect(Math.abs((await hit.locator('.mail-search-folder').boundingBox())!.x - subjectX)).toBeLessThanOrEqual(1);

  // One clear button empties the search and brings the list back.
  await listPane.getByRole('button', { name: 'Clear search' }).click();
  await expect(search).toHaveValue('');
  await expect(results).toHaveCount(0);

  // Ctrl+K from Mail starts out searching Mail; Backspace widens it.
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Search and commands' });
  const command = palette.getByRole('combobox');
  const scope = palette.getByRole('button', { name: /Searching Mail only/ });
  await expect(scope).toBeVisible();
  await expect(command).toHaveAttribute('placeholder', 'Search mail, or type > for commands');
  await command.fill('october');
  await expect(palette.getByRole('group', { name: 'Email', exact: true }).getByRole('option', { name: /Your October invoice/ })).toBeVisible();
  await command.fill('');
  await command.press('Backspace');
  await expect(scope).toHaveCount(0);
  await expect(command).toHaveAttribute('placeholder', 'Search or type > for commands');
});
