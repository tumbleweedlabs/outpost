import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import {
  createMemoryTextFileStore,
  createPreFirstPaintAppearanceStore,
} from '../../auth/wipe';
import {
  createLiveAppearanceSyncController,
  patchAppearancePreferences,
  type ServerPreferences,
} from './appearance-sync';

function makePreferences(overrides: Partial<ServerPreferences> = {}): ServerPreferences {
  return {
    theme: 'graphite',
    mode: 'system',
    surface: 'flat',
    etag: '"prefs-v1"',
    ...overrides,
  } as unknown as ServerPreferences;
}

describe('createLiveAppearanceSyncController self-echo re-entrancy guards (L1)', () => {
  it('skips GET /api/v1/me/preferences for both settled-patch and in-flight-patch syncChange echoes, while fetching genuinely newer remote seqs', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const appearanceCacheStore = createPreFirstPaintAppearanceStore(
      { persistentBaseDir: '/persist', cacheBaseDir: '/cache' },
      createMemoryTextFileStore(),
    );

    let resolveInFlightPatch!: (value: {
      readonly data: ServerPreferences;
      readonly response: Response;
    }) => void;
    const inFlightPatchPromise = new Promise<{
      readonly data: ServerPreferences;
      readonly response: Response;
    }>((resolve) => {
      resolveInFlightPatch = resolve;
    });

    let patchCallCount = 0;
    const getMock = jest.fn(async () => ({
      data: makePreferences({ theme: 'evergreen', mode: 'light', etag: '"prefs-v4"' }),
      response: new Response(null, {
        status: 200,
        headers: { ETag: '"prefs-v4"', 'X-Outpost-Latest-Seq': '44' },
      }),
    }));
    const patchMock = jest.fn(async () => {
      patchCallCount += 1;
      if (patchCallCount === 1) {
        return {
          data: makePreferences({ theme: 'cobalt', mode: 'dark', etag: '"prefs-v2"' }),
          response: new Response(null, {
            status: 200,
            headers: { ETag: '"prefs-v2"', 'X-Outpost-Latest-Seq': '42' },
          }),
        };
      }
      return inFlightPatchPromise;
    });

    const apiClient = {
      GET: getMock,
      PATCH: patchMock,
    } as unknown as OutpostApiClient;

    const applied: { readonly paletteId: string; readonly mode: string }[] = [];
    const controller = createLiveAppearanceSyncController({
      apiClient,
      queryClient,
      getAppearanceCacheStore: () => appearanceCacheStore,
      onApply: (appearance) => {
        applied.push({ paletteId: appearance.paletteId, mode: appearance.mode });
      },
    });

    try {
      // 1. Settled-patch self-echo: local PATCH records seq 42, so an SSE/delta echo
      // carrying seq 42 triggers zero extra GET /api/v1/me/preferences requests.
      const firstPatch = await patchAppearancePreferences(apiClient, {
        patch: { paletteId: 'cobalt', mode: 'dark' },
        ifMatch: '"prefs-v1"',
        queryClient,
        appearanceCacheStore,
      });
      expect(firstPatch.status).toBe('ok');

      await controller.sync({
        syncChange: {
          seq: 42,
          pillar: 'settings',
          resource_type: 'preferences',
          resource_id: 'me',
          op: 'upsert',
        },
      });
      expect(getMock).not.toHaveBeenCalled();

      // 2. In-flight-patch self-echo: while a second local PATCH is actively in flight,
      // an arriving syncChange with a higher seq (43) is also skipped without issuing GET.
      const secondPatchPromise = patchAppearancePreferences(apiClient, {
        patch: { paletteId: 'crimson', mode: 'light' },
        ifMatch: '"prefs-v2"',
        queryClient,
        appearanceCacheStore,
      });

      await controller.sync({
        syncChange: {
          seq: 43,
          pillar: 'settings',
          resource_type: 'preferences',
          resource_id: 'me',
          op: 'upsert',
        },
      });
      expect(getMock).not.toHaveBeenCalled();

      resolveInFlightPatch({
        data: makePreferences({ theme: 'crimson', mode: 'light', etag: '"prefs-v3"' }),
        response: new Response(null, {
          status: 200,
          headers: { ETag: '"prefs-v3"', 'X-Outpost-Latest-Seq': '43' },
        }),
      });
      const secondPatch = await secondPatchPromise;
      expect(secondPatch.status).toBe('ok');

      // Settled echo for seq 43 still triggers zero GETs.
      await controller.sync({
        syncChange: {
          seq: 43,
          pillar: 'settings',
          resource_type: 'preferences',
          resource_id: 'me',
          op: 'upsert',
        },
      });
      expect(getMock).not.toHaveBeenCalled();

      // 3. A genuinely newer remote change (seq 44) after the patch settles DOES fetch and apply.
      await controller.sync({
        syncChange: {
          seq: 44,
          pillar: 'settings',
          resource_type: 'preferences',
          resource_id: 'me',
          op: 'upsert',
        },
      });
      expect(getMock).toHaveBeenCalledTimes(1);
      expect(applied).toEqual([{ paletteId: 'evergreen', mode: 'light' }]);
      expect(await appearanceCacheStore.read()).toMatchObject({
        paletteId: 'evergreen',
        mode: 'light',
        etag: '"prefs-v4"',
      });
    } finally {
      queryClient.clear();
    }
  });
});
