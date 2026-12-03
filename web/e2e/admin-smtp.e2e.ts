import { admin, expect, post, test } from './instance';

test('Outbound SMTP screen shows form, loopback security option, Send test email, keyboard and narrow layout', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);

  await page.goto('/admin');
  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'Outbound SMTP', exact: true }).click();
  await expect(page).toHaveURL(origin + '/admin/smtp');

  const smtp = page.getByTestId('admin-smtp');
  await expect(smtp.getByRole('heading', { name: 'Outbound SMTP' })).toBeVisible();

  // Switch to loopback-only local relay via Advanced disclosure and verify default port updates.
  const advanced = smtp.getByTestId('admin-smtp-advanced');
  await advanced.locator('summary').focus();
  await page.keyboard.press('Enter');
  await smtp.getByLabel('Local relay (plain connection, loopback only)').check();
  await expect(smtp.getByLabel('Port')).toHaveValue('25');

  // Enter a host and set a new password with Show/Hide toggle.
  await smtp.getByLabel('SMTP host').fill('127.0.0.1');
  await smtp.getByLabel('Password').selectOption('replace');
  await smtp.getByLabel('New SMTP password').fill('local-relay-secret');
  const togglePassword = smtp.getByRole('button', { name: 'Show password' });
  await togglePassword.focus();
  await page.keyboard.press('Enter');
  await expect(smtp.getByRole('button', { name: 'Hide password' })).toHaveAttribute('aria-pressed', 'true');

  // Save placeholder settings.
  await smtp.getByRole('button', { name: 'Save SMTP settings' }).click();
  await expect(smtp.getByRole('status')).toContainText('127.0.0.1:25');

  // Send test email via keyboard and verify response targets the signed-in Admin address.
  const testSection = page.getByTestId('admin-smtp-test');
  const sendTest = testSection.getByRole('button', { name: 'Send test email' });
  await sendTest.focus();
  await page.keyboard.press('Enter');
  await expect(testSection.getByRole('status')).toContainText(admin.email);
  await expect(testSection.getByRole('status')).toContainText('127.0.0.1:25');

  // Narrow viewport (< 768px) stays free of horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(smtp.getByRole('heading', { name: 'Outbound SMTP' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
