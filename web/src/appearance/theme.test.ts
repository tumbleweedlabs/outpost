import { describe, expect, it } from 'vitest';
import { bootstrapAppearance, resolveAppearance, themeIDs } from './theme';

describe('appearance before mounting React', () => {
  it('applies saved attributes even before a UI store exists', () => {
    const root = { dataset: {} };
    bootstrapAppearance(root, () => '{"theme":"nordic","mode":"light","surface":"flat"}', true, themeIDs);
    expect(root.dataset).toEqual({ theme: 'nordic', mode: 'light', surface: 'flat' });
  });

  it('uses the system scheme when browser storage is blocked', () => {
    const root = { dataset: {} };
    bootstrapAppearance(root, () => { throw new Error('Storage blocked'); }, true, themeIDs);
    expect(root.dataset).toEqual({ theme: 'graphite', mode: 'dark', surface: 'inset' });
  });

  it.each(themeIDs)('recognizes the %s palette in system mode', (theme) => {
    expect(resolveAppearance(JSON.stringify({ theme, mode: 'system', surface: 'hybrid' }), false))
      .toEqual({ theme, mode: 'light', surface: 'hybrid' });
  });

  it.each(['not JSON', 'null', '[]', '{"theme":"invalid","mode":"invalid","surface":"invalid"}'])(
    'uses defaults for an invalid cache value %s', (stored) => {
      expect(resolveAppearance(stored, false)).toEqual({ theme: 'graphite', mode: 'light', surface: 'inset' });
    },
  );
});
