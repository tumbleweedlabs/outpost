import type { Locator } from '@playwright/test';
import { expect, test } from './instance';

/** The Show/Hide eye button that belongs to a password or secret input. */
function eyeButton(input: Locator) {
  return input.locator('xpath=..').getByRole('button', { name: /^(Show|Hide) / });
}

function caret(input: Locator) {
  return input.evaluate((element: HTMLInputElement) => [
    element.selectionStart,
    element.selectionEnd,
  ]);
}

test('a password is masked until its eye button shows it, and the text, caret and focus stay put', async ({
  page,
}) => {
  await page.goto('/setup');
  const password = page.getByLabel('Password', { exact: true });
  const eye = eyeButton(password);

  // Masked to start with, with one icon button that says what it will do.
  await expect(password).toHaveAttribute('type', 'password');
  await expect(eye).toHaveAccessibleName('Show password');
  await expect(eye.locator('svg')).toBeVisible();
  await expect(eye).toHaveText('Show password');
  const field = (await password.boundingBox())!;
  const button = (await eye.boundingBox())!;
  expect(button.x).toBeGreaterThan(field.x);
  expect(button.x + button.width).toBeLessThanOrEqual(field.x + field.width);
  expect(button.y).toBeGreaterThanOrEqual(field.y);
  expect(button.y + button.height).toBeLessThanOrEqual(field.y + field.height);

  // Clicking it mid-typing shows the text and leaves the caret where it was.
  await password.pressSequentially('correct horse');
  for (let moved = 0; moved < 5; moved += 1) await password.press('ArrowLeft');
  expect(await caret(password)).toEqual([8, 8]);
  await eye.click();
  await expect(password).toHaveAttribute('type', 'text');
  await expect(password).toHaveValue('correct horse');
  await expect(password).toBeFocused();
  expect(await caret(password)).toEqual([8, 8]);
  await expect(eye).toHaveAccessibleName('Hide password');
  await page.keyboard.type('battery ');
  await expect(password).toHaveValue('correct battery horse');

  // Clicking again masks it, still without moving anything.
  await eye.click();
  await expect(password).toHaveAttribute('type', 'password');
  await expect(password).toHaveValue('correct battery horse');
  await expect(password).toBeFocused();
  expect(await caret(password)).toEqual([16, 16]);
  await expect(eye).toHaveAccessibleName('Show password');

  // From the keyboard the button is the next stop, and it keeps focus while it toggles.
  await page.keyboard.press('Tab');
  await expect(eye).toBeFocused();
  await page.keyboard.press('Space');
  await expect(password).toHaveAttribute('type', 'text');
  await expect(eye).toHaveAccessibleName('Hide password');
  await expect(eye).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(password).toHaveAttribute('type', 'password');
  await expect(password).toHaveValue('correct battery horse');
  await expect(eye).toBeFocused();
});
