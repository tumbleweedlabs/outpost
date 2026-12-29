import { admin, post, test } from './instance';
import { seedSurfaceRecords, walkPhoneSurfaceParity } from './surface-helpers';
import { surfaceWalks } from './surface-manifest';

test.describe.configure({ mode: 'parallel' });
test.use({ preSeedAdmin: true });

test.describe('Phone Surface parity — User Settings upright (390×800 touch)', () => {
  test.use({ viewport: { width: 390, height: 800 }, hasTouch: true });

  test('every User Settings section ignores saved Surface style and obeys phone-look invariants upright (390×800)', async ({
    page,
    context,
    origin,
    fakeMail,
    dataDir,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    const ids = await seedSurfaceRecords(surfaceWalks.settings, {
      context,
      origin,
      fakeMail,
      dataDir,
    });
    await walkPhoneSurfaceParity(page, context, origin, surfaceWalks.settings, ids);
  });
});

test.describe('Phone Surface parity — User Settings sideways (844×390 touch)', () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true });

  test('every User Settings section ignores saved Surface style and obeys phone-look invariants sideways (844×390)', async ({
    page,
    context,
    origin,
    fakeMail,
    dataDir,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    const ids = await seedSurfaceRecords(surfaceWalks.settings, {
      context,
      origin,
      fakeMail,
      dataDir,
    });
    await walkPhoneSurfaceParity(page, context, origin, surfaceWalks.settings, ids);
  });
});
