import { admin, expect, post, test } from './instance';

test.use({ fakeMailSMTPAllowNoAuth: true });

test('Outbound SMTP saves loopback relay settings, sends a real test email via keyboard, and fits a narrow screen', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);

  await page.goto('/admin');
  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'Email delivery', exact: true }).click();
  await expect(page).toHaveURL(origin + '/admin/email');

  const smtp = page.getByTestId('admin-smtp');
  await expect(smtp.getByRole('heading', { name: 'Email delivery' })).toBeVisible();
  await expect(smtp.getByText('Not configured', { exact: true })).toBeVisible();

  const testSection = page.getByTestId('admin-smtp-test');
  await expect(testSection.getByRole('button', { name: 'Send test email' })).toBeDisabled();

  // Open Advanced disclosure via keyboard, pick loopback-only local relay, and confirm default port updates.
  const advanced = smtp.getByTestId('admin-smtp-advanced');
  await advanced.locator('summary').focus();
  await page.keyboard.press('Enter');
  await smtp.getByLabel('Local relay (plain connection, loopback only)').check();
  await expect(smtp.getByLabel('Port')).toHaveValue('25');

  // Fill the fake loopback SMTP server with no login, and verify keyboard password Show/Hide toggle.
  await smtp.getByLabel('SMTP host').fill(fakeMail.smtpHost);
  await smtp.getByLabel('Port').fill(String(fakeMail.smtpPort));
  await smtp.getByLabel('From address').fill('outpost@example.test');
  await smtp.getByLabel('Password', { exact: true }).selectOption('replace');
  await smtp.getByLabel('New SMTP password').fill('temporary-secret');
  const togglePassword = smtp.getByRole('button', { name: 'Show password' });
  await togglePassword.focus();
  await page.keyboard.press('Enter');
  await expect(smtp.getByRole('button', { name: 'Hide password' })).toHaveAttribute('aria-pressed', 'true');
  // Return to unauthenticated relay (no username, no password).
  await smtp.getByLabel('Password', { exact: true }).selectOption('keep');

  // Save settings.
  await smtp.getByRole('button', { name: 'Save SMTP settings' }).click();
  await expect(smtp.getByRole('status')).toContainText('SMTP settings saved.');
  await expect(smtp.getByText('Configured', { exact: true })).toBeVisible();

  // Reload to confirm persistence and verify Advanced auto-opens for local_bridge.
  await page.reload();
  await expect(smtp.getByLabel('SMTP host')).toHaveValue(fakeMail.smtpHost);
  await expect(smtp.getByLabel('Port')).toHaveValue(String(fakeMail.smtpPort));
  await expect(smtp.getByLabel('From address')).toHaveValue('outpost@example.test');
  await expect(smtp.getByLabel('Local relay (plain connection, loopback only)')).toBeChecked();

  // Send a real test email via keyboard and verify both the server's 250 answer and the received message.
  const sendTest = testSection.getByRole('button', { name: 'Send test email' });
  await expect(sendTest).toBeEnabled();
  await sendTest.focus();
  await page.keyboard.press('Enter');
  await expect(testSection.getByRole('status')).toContainText(admin.email);
  await expect(testSection.getByRole('status')).toContainText('250');

  const delivered = await fakeMail.smtpMessages();
  expect(delivered).toHaveLength(1);
  expect(delivered[0]?.username).toBe('');
  expect(delivered[0]?.from).toBe('outpost@example.test');
  expect(delivered[0]?.to).toEqual([admin.email]);
  expect(delivered[0]?.data).toContain('Subject: Outpost outbound SMTP test email');

  // Narrow viewport (< 768px) stays free of horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(smtp.getByRole('heading', { name: 'Email delivery' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
