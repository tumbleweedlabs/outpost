import { admin, expect, post, test } from './instance';

test.use({ fakeMailSMTPAllowNoAuth: true });

test('Email delivery is set up in two steps, mail server then sender and test, then shows a status card', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);

  await page.goto('/admin');
  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'Email delivery', exact: true }).click();
  await expect(page).toHaveURL(origin + '/admin/email');

  // Off: an explanation and Set up, with no empty fields.
  const smtp = page.getByTestId('admin-smtp');
  await expect(smtp.getByRole('heading', { name: 'Email delivery' })).toBeVisible();
  await expect(smtp.getByTestId('admin-smtp-off')).toBeVisible();
  await expect(smtp.getByRole('textbox')).toHaveCount(0);
  await smtp.getByRole('button', { name: 'Set up' }).click();

  const dialog = page.getByTestId('smtp-dialog');
  // Step 1, the mail server: sign-in fields wait behind "Needs sign-in".
  await expect(dialog).toContainText('Step 1 of 2: Mail server');
  await expect(dialog.getByLabel('Port', { exact: true })).toHaveValue('587');
  await expect(dialog.getByLabel('Send from')).toBeHidden();
  await expect(dialog.getByLabel('Username')).toHaveCount(0);
  await dialog.getByRole('switch', { name: 'Needs sign-in' }).check();
  await expect(dialog.getByLabel('Username')).toBeVisible();
  await dialog.getByRole('switch', { name: 'Needs sign-in' }).uncheck();
  await expect(dialog.getByLabel('Username')).toHaveCount(0);
  await expect(dialog.getByLabel('Local relay (plain connection, loopback only)')).toBeHidden();
  // Advanced opens from the keyboard and holds the loopback-only relay.
  await dialog.getByTestId('admin-smtp-advanced').locator('summary').focus();
  await page.keyboard.press('Enter');
  await dialog.getByLabel('Local relay (plain connection, loopback only)').check();
  await expect(dialog.getByLabel('Port', { exact: true })).toHaveValue('25');

  // Next checks the server step before moving on.
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(dialog).toContainText('Step 1 of 2: Mail server');
  await dialog.getByLabel('Mail server').fill(fakeMail.smtpHost);
  await dialog.getByLabel('Port', { exact: true }).fill(String(fakeMail.smtpPort));
  await dialog.getByRole('button', { name: 'Next' }).click();

  // Step 2, sender and test. Back keeps what was typed.
  await expect(dialog).toContainText('Step 2 of 2: Sender & test');
  await dialog.getByRole('button', { name: 'Back' }).click();
  await expect(dialog.getByLabel('Mail server')).toHaveValue(fakeMail.smtpHost);
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByLabel('Send from').fill('outpost@example.test');
  // The button names what happens, and the dialog names who gets the test.
  await expect(dialog).toContainText(admin.email);
  await dialog.getByRole('button', { name: 'Save and send test email' }).click();
  const reply = dialog.getByTestId('smtp-test-reply');
  await expect(reply).toContainText(`Test email accepted for ${admin.email}`);
  await expect(reply).toContainText('250');
  await dialog.getByRole('button', { name: 'Done' }).click();

  const delivered = await fakeMail.smtpMessages();
  expect(delivered).toHaveLength(1);
  expect(delivered[0]?.username).toBe('');
  expect(delivered[0]?.from).toBe('outpost@example.test');
  expect(delivered[0]?.to).toEqual([admin.email]);
  expect(delivered[0]?.data).toContain('Subject: Outpost outbound SMTP test email');

  // On: a status card that survives a reload, with Send test.
  await page.reload();
  const status = smtp.getByTestId('admin-smtp-status');
  await expect(status).toContainText('From outpost@example.test');
  await expect(status).toContainText(`${fakeMail.smtpHost}:${fakeMail.smtpPort}`);
  const sendTest = status.getByRole('button', { name: 'Send test' });
  await sendTest.focus();
  await page.keyboard.press('Enter');
  await expect(status.getByTestId('smtp-test-reply')).toContainText(admin.email);
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(2);

  // Edit opens the same dialog with the saved values.
  await status.getByRole('button', { name: 'Edit' }).click();
  await expect(dialog.getByLabel('Mail server')).toHaveValue(fakeMail.smtpHost);
  await expect(dialog.getByLabel('Local relay (plain connection, loopback only)')).toBeChecked();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // The phone layout stays free of sideways scrolling, and the dialog's actions stay on screen.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(status).toBeVisible();
  await status.getByRole('button', { name: 'Edit' }).click();
  await dialog.getByRole('switch', { name: 'Needs sign-in' }).check();
  await dialog.getByTestId('admin-smtp-advanced').locator('summary').click();
  await expect(dialog.getByRole('button', { name: 'Next' })).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeInViewport({ ratio: 1 });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

  await status.getByRole('button', { name: 'Turn off' }).click();
  await page.getByRole('alertdialog', { name: 'Turn off email delivery?' }).getByRole('button', { name: 'Turn off' }).click();
  await expect(smtp.getByTestId('admin-smtp-off')).toBeVisible();
});
