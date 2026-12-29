import type { Locator, Page } from '@playwright/test';
import { admin, expect, openUserMenu, post, profile as readProfile, test } from './instance';

test.use({ preSeedAdmin: true });

/** A 240 by 120 picture: the left half one colour, the right half another. */
async function imageFile(page: Page, left: string, right: string, type = 'image/png') {
  const encoded = await page.evaluate(
    ([first, second, mime]) => {
      const canvas = document.createElement('canvas');
      canvas.width = 240;
      canvas.height = 120;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = first;
      ctx.fillRect(0, 0, 120, 120);
      ctx.fillStyle = second;
      ctx.fillRect(120, 0, 120, 120);
      return canvas.toDataURL(mime).split(',')[1]!;
    },
    [left, right, type] as const,
  );
  return {
    name: type === 'image/jpeg' ? 'portrait.jpg' : 'portrait.png',
    mimeType: type,
    buffer: Buffer.from(encoded, 'base64'),
  };
}

/** Waits until the image has loaded and its left-middle pixel is `rgb`, give or take JPEG noise. */
async function checkPixel(image: Locator, rgb: number[]) {
  await expect(image).toBeVisible();
  await expect
    .poll(async () => {
      const pixel = await image.evaluate((node: HTMLImageElement) => {
        if (!node.complete || !node.naturalWidth) return null;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d')!;
        context.drawImage(node, node.naturalWidth / 4, node.naturalHeight / 2, 1, 1, 0, 0, 1, 1);
        return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
      });
      return pixel?.every((channel, index) => Math.abs(channel - rgb[index]!) <= 5);
    })
    .toBe(true);
}

test.describe('Profile & Appearance', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('the display name edits in place and shows in the User menu at once', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/settings/profile');
    const profile = page.getByTestId('profile-settings');
    // The User menu's avatar shows the name's initials; the open menu shows the name.
    const avatar = page.getByTestId('profile-menu');
    const menuName = async () => {
      const shown = await (
        await openUserMenu(page)
      )
        .getByTestId('user-menu-account')
        .locator('strong')
        .textContent();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menu')).toHaveCount(0);
      return shown;
    };
    const name = (await profile.locator('#display-name .profile-value > span').textContent()) ?? '';
    expect(name).not.toBe('');
    expect(await menuName()).toBe(name);

    // Username and email belong to the Admin.
    await expect(profile.getByText('Managed by your Admin')).toHaveCount(2);
    await expect(profile.getByRole('textbox')).toHaveCount(0);

    // Esc cancels.
    await profile.getByRole('button', { name: 'Change display name' }).click();
    const field = profile.getByRole('textbox', { name: 'Display name' });
    await expect(field).toBeFocused();
    await field.fill('Not saved');
    await page.keyboard.press('Escape');
    await expect(field).toHaveCount(0);
    await expect(profile).toContainText(name);
    await expect(profile.getByRole('button', { name: 'Change display name' })).toBeFocused();

    // There is no Save or Cancel button: Enter or leaving the field saves.
    await profile.getByRole('button', { name: 'Change display name' }).click();
    await expect(profile.getByRole('button', { name: /^(Save|Cancel)$/ })).toHaveCount(0);
    await expect(profile.getByText('Enter to save · Esc to cancel')).toBeVisible();

    // An empty name is never saved: leaving the field puts the old name back.
    await field.fill('   ');
    await field.blur();
    await expect(field).toHaveCount(0);
    await expect(profile).toContainText(name);

    // Enter saves, and the User menu shows the new name without a reload.
    await profile.getByRole('button', { name: 'Change display name' }).click();
    await field.fill('  Avery Quinn  ');
    await page.keyboard.press('Enter');
    await expect(field).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'Display name saved' })).toBeVisible();
    await expect(profile).toContainText('Avery Quinn');
    await expect(profile.getByRole('button', { name: 'Change display name' })).toBeFocused();
    await expect(avatar).toHaveText('AQ');
    expect(await menuName()).toBe('Avery Quinn');

    // Leaving the field saves too.
    await profile.getByRole('button', { name: 'Change display name' }).click();
    await field.fill('Avery Q');
    await field.blur();
    await expect(field).toHaveCount(0);
    await expect(profile.locator('#display-name .profile-value > span')).toHaveText('Avery Q');
    expect(await menuName()).toBe('Avery Q');
    await expect
      .poll(async () => (await (await page.request.get('/api/v1/me')).json()).display_name)
      .toBe('Avery Q');

    await profile.getByRole('button', { name: 'Change display name' }).click();
    await field.fill('Avery Quinn');
    await page.keyboard.press('Enter');
    await expect(profile.locator('#display-name .profile-value > span')).toHaveText('Avery Quinn');

    await page.reload();
    await expect(page.getByTestId('profile-settings')).toContainText('Avery Quinn');
    await expect(avatar).toHaveText('AQ');
    expect(await menuName()).toBe('Avery Quinn');
  });

  test('a profile photo is cropped, uploaded, replaced and removed, and the Workspace Header follows at once', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    // Every read of the photo the page makes, by its answer.
    const photoReads: number[] = [];
    page.on('response', (response) => {
      if (
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname === '/api/v1/me/photo'
      )
        photoReads.push(response.status());
    });
    await page.goto('/settings/profile');
    const profile = page.getByTestId('profile-settings');
    const trigger = page.getByTestId('profile-menu');
    const crop = page.getByRole('dialog', { name: 'Crop photo' });
    const portrait = profile.getByRole('img', { name: 'Profile photo' });
    const saved = page.getByTestId('toast').filter({ hasText: 'Profile photo saved' });

    // No photo yet: initials in both places, and nothing asks the Instance for one.
    await expect(trigger).toHaveText(/^\p{Lu}{1,2}$/u);
    const initials = (await trigger.textContent())!;
    await expect(profile.locator('.profile-photo .user-avatar')).toHaveText(initials);
    await expect(page.locator('.user-avatar img')).toHaveCount(0);
    await expect(profile.getByRole('button', { name: 'Remove photo' })).toHaveCount(0);
    expect(photoReads).toEqual([]);

    // Pick a wide picture, crop its right half and upload it.
    await profile
      .getByLabel('Add photo')
      .setInputFiles(await imageFile(page, '#ff0000', '#0000ff'));
    await expect(crop).toBeVisible();
    await crop.getByLabel('Horizontal position').press('End');
    await crop.getByRole('button', { name: 'Use crop' }).click();
    await expect(crop).toBeHidden();
    await expect(saved).toBeVisible();
    await checkPixel(portrait, [0, 0, 255]);
    await checkPixel(trigger.locator('img'), [0, 0, 255]);
    await expect(trigger).toHaveText('');

    // The Instance holds a square JPEG of 512 pixels, under the profile's new tag.
    const tag = (await readProfile(page)).photo_etag;
    expect(tag).toMatch(/^[0-9a-f]+$/);
    await expect(trigger.locator('img')).toHaveAttribute('src', '/api/v1/me/photo?v=' + tag);
    const stored = await context.request.get(origin + '/api/v1/me/photo');
    expect(stored.headers()['content-type']).toBe('image/jpeg');
    expect(
      await page.evaluate(async () => {
        const bitmap = await createImageBitmap(await (await fetch('/api/v1/me/photo')).blob());
        return [bitmap.width, bitmap.height];
      }),
    ).toEqual([512, 512]);

    // It is still there after a reload.
    await page.reload();
    await checkPixel(portrait, [0, 0, 255]);
    await checkPixel(trigger.locator('img'), [0, 0, 255]);

    // Cancelling a crop keeps the photo.
    const green = await imageFile(page, '#00ff00', '#ffff00', 'image/jpeg');
    await profile.getByLabel('Replace photo').setInputFiles(green);
    await expect(crop).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(crop).toBeHidden();
    await checkPixel(portrait, [0, 0, 255]);
    expect((await readProfile(page)).photo_etag).toBe(tag);

    // Replacing it shows the new photo in both places with no reload.
    await expect(saved).toHaveCount(0);
    await profile.getByLabel('Replace photo').setInputFiles(green);
    await crop.getByLabel('Horizontal position').press('Home');
    await crop.getByRole('button', { name: 'Use crop' }).click();
    await expect(saved).toBeVisible();
    await checkPixel(portrait, [0, 255, 0]);
    await checkPixel(trigger.locator('img'), [0, 255, 0]);
    expect((await readProfile(page)).photo_etag).not.toBe(tag);

    // Removing it brings the initials back in both places.
    await profile.getByRole('button', { name: 'Remove photo' }).click();
    await expect(
      page.getByTestId('toast').filter({ hasText: 'Profile photo removed' }),
    ).toBeVisible();
    await expect(page.locator('.user-avatar img')).toHaveCount(0);
    await expect(trigger).toHaveText(initials);
    await expect(profile.locator('.profile-photo .user-avatar')).toHaveText(initials);
    await expect(profile.getByRole('button', { name: 'Remove photo' })).toHaveCount(0);
    await expect(profile.getByLabel('Add photo')).toBeEnabled();
    expect((await readProfile(page)).photo_etag).toBeUndefined();
    expect((await context.request.get(origin + '/api/v1/me/photo')).status()).toBe(404);

    // With no photo, a fresh page asks for none, and no read of the photo ever failed.
    photoReads.length = 0;
    await page.reload();
    await expect(trigger).toHaveText(initials);
    await expect(profile.locator('.profile-photo .user-avatar')).toHaveText(initials);
    expect(photoReads).toEqual([]);
  });

  test('a file that cannot be a profile photo shows an inline error and leaves the form working', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/settings/profile');
    const profile = page.getByTestId('profile-settings');
    const trigger = page.getByTestId('profile-menu');
    const crop = page.getByRole('dialog', { name: 'Crop photo' });
    const picker = profile.getByLabel('Add photo');
    const error = profile.getByRole('alert');
    const good = await imageFile(page, '#ff0000', '#0000ff');

    // Not a picture at all.
    await picker.setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('not a picture'),
    });
    await expect(error).toHaveText('Choose a valid JPEG or PNG image.');
    await expect(crop).toBeHidden();
    await expect(picker).toHaveAttribute('aria-invalid', 'true');
    await expect(picker).toHaveAccessibleDescription('Choose a valid JPEG or PNG image.');

    // A file too large to open.
    await picker.setInputFiles({
      name: 'huge.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
    });
    await expect(error).toHaveText('Choose a JPEG or PNG image under 10 MiB.');

    // A picture with more pixels than the browser should decode.
    const oversized = await imageFile(page, '#ff0000', '#0000ff');
    oversized.buffer.writeUInt32BE(10_000, 16);
    oversized.buffer.writeUInt32BE(10_000, 20);
    await picker.setInputFiles(oversized);
    await expect(error).toContainText('40 megapixels');
    await expect(trigger.locator('img')).toHaveCount(0);

    // The Instance turns a photo down: its reason shows in the same place.
    await page.route('**/api/v1/me/photo', (route) =>
      route.request().method() === 'PUT'
        ? route.fulfill({
            status: 422,
            contentType: 'application/problem+json',
            body: JSON.stringify({
              status: 422,
              code: 'invalid_profile_photo',
              title: 'Unprocessable Entity',
              detail: 'Choose a square JPEG or PNG photo up to 512 pixels per side and 1 MiB',
            }),
          })
        : route.fallback(),
    );
    await picker.setInputFiles(good);
    await expect(error).toHaveCount(0);
    await crop.getByRole('button', { name: 'Use crop' }).click();
    await expect(error).toHaveText(
      'Choose a square JPEG or PNG photo up to 512 pixels per side and 1 MiB',
    );
    await expect(trigger.locator('img')).toHaveCount(0);
    await page.unroute('**/api/v1/me/photo');

    // The rest of the form still works with the error showing.
    await profile.getByRole('button', { name: 'Change display name' }).click();
    await profile.getByRole('textbox', { name: 'Display name' }).fill('Avery Quinn');
    await page.keyboard.press('Enter');
    await expect(profile.locator('#display-name .profile-value > span')).toHaveText('Avery Quinn');
    await expect(trigger).toHaveText('AQ');
    await expect(error).toBeVisible();

    // A good picture clears the error and uploads.
    await picker.setInputFiles(good);
    await expect(error).toHaveCount(0);
    await crop.getByRole('button', { name: 'Use crop' }).click();
    await checkPixel(profile.getByRole('img', { name: 'Profile photo' }), [255, 0, 0]);
    await checkPixel(trigger.locator('img'), [255, 0, 0]);
    await expect(error).toHaveCount(0);
  });

  test('each appearance choice is one click and applies at once', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/settings/profile');
    const html = page.locator('html');
    const mode = page.getByRole('group', { name: 'Color mode' });
    const palette = page.getByRole('group', { name: 'Palette' });
    const surface = page.getByRole('group', { name: 'Surface' });

    await mode.getByRole('radio', { name: 'Dark' }).click();
    await expect(html).toHaveAttribute('data-mode', 'dark');
    await expect(mode.getByRole('radio', { name: 'Dark' })).toBeChecked();

    await palette.getByRole('radio', { name: 'Evergreen' }).click();
    await expect(html).toHaveAttribute('data-theme', 'evergreen');

    await surface.getByRole('radio', { name: /^Flat Architectural/ }).click();
    await expect(html).toHaveAttribute('data-surface', 'flat');

    // The keyboard moves between choices like any radio group.
    await mode.getByRole('radio', { name: 'Dark' }).focus();
    await page.keyboard.press('ArrowLeft');
    await expect(html).toHaveAttribute('data-mode', 'light');

    // Wait until the server has every choice before reloading.
    await expect
      .poll(async () => {
        const saved = await (await page.request.get('/api/v1/me/preferences')).json();
        return [saved.theme, saved.surface, saved.mode];
      })
      .toEqual(['evergreen', 'flat', 'light']);
    await page.reload();
    await expect(html).toHaveAttribute('data-theme', 'evergreen');
    await expect(html).toHaveAttribute('data-surface', 'flat');
    await expect(html).toHaveAttribute('data-mode', 'light');
    await expect(
      page.getByRole('group', { name: 'Palette' }).getByRole('radio', { name: 'Evergreen' }),
    ).toBeChecked();
  });
});
