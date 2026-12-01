import { admin, connectLocalBridgeMailAccount, expect, post, test } from './instance';

test('searches Email from the / field with filter chips and from the Command Palette', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);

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
