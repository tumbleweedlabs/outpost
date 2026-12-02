import { admin, connectLocalBridgeMailAccount, expect, post, setPreferences, test } from './instance';

test('searches Email from the / field with filter chips and from the Command Palette', async ({ page, context, origin, fakeMail }) => {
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
  const search = page.getByRole('searchbox', { name: 'Search Email' });
  await expect(search).toBeFocused();

  // Subject and body both match; Trash stays out by default.
  await search.fill('permit');
  const results = page.getByTestId('mail-search-results');
  await expect(results.getByRole('status')).toHaveText('2 matching messages');
  await expect(results.getByRole('button', { name: /Quarterly permit renewal/ })).toBeVisible();
  await expect(results.getByRole('button', { name: /Workshop lunch/ })).toBeVisible();
  await expect(results.getByRole('button', { name: /Old permit draft/ })).toHaveCount(0);
  await expect(results.getByRole('button', { name: /Quarterly permit renewal/ }).locator('mark').first()).toHaveText(/permit/i);

  // Chips add and remove operators in the query text.
  const chips = page.getByRole('group', { name: 'Search filters' });
  await chips.getByRole('checkbox', { name: 'Include Trash and Spam' }).check();
  await expect(search).toHaveValue('permit in:anywhere');
  await expect(results.getByRole('status')).toHaveText('3 matching messages');
  await expect(results.getByRole('button', { name: /Old permit draft/ })).toBeVisible();
  await chips.getByRole('checkbox', { name: 'Include Trash and Spam' }).uncheck();
  await chips.getByRole('checkbox', { name: 'Flagged' }).check();
  await expect(search).toHaveValue('permit is:flagged');
  await expect(results.getByRole('status')).toHaveText('1 matching message');
  await expect(results.getByRole('button', { name: /Workshop lunch/ })).toBeVisible();

  // Operators typed by hand work too, and a result opens in the reading pane.
  await search.fill('from:samira hazelnut');
  await expect(results.getByRole('status')).toHaveText('1 matching message');
  await results.getByRole('button', { name: /Quarterly permit renewal/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Quarterly permit renewal', exact: true })).toBeVisible();

  // An unread result stays open after reading it takes it out of is:unread.
  await search.fill('is:unread');
  await results.getByRole('button', { name: /Workshop lunch/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Workshop lunch', exact: true })).toBeVisible();
  await readingPane.getByRole('button', { name: 'Mark read', exact: true }).click();
  await expect(listPane.getByRole('status')).toHaveText('No messages match this search.');
  await expect(readingPane.getByRole('heading', { name: 'Workshop lunch', exact: true })).toBeVisible();

  // Chips leave quoted phrases alone.
  await search.fill('"is:flagged permit"');
  await chips.getByRole('checkbox', { name: 'Flagged' }).check();
  await expect(search).toHaveValue('"is:flagged permit" is:flagged');
  await chips.getByRole('checkbox', { name: 'Flagged' }).uncheck();
  await expect(search).toHaveValue('"is:flagged permit"');

  await search.fill('');
  await expect(results).toHaveCount(0);
  await expect(listPane.getByRole('button', { name: /Workshop lunch/ })).toBeVisible();

  // The Command Palette shows an Email group, and mail: limits it to Email.
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Search and commands' });
  const command = palette.getByRole('combobox');
  const email = palette.getByRole('group', { name: 'Email', exact: true });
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
  const search = page.getByRole('searchbox', { name: 'Search Email' });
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
