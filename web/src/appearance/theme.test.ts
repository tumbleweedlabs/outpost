import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bootstrapAppearance, resolveAppearance, themeIDs, themeNames } from './theme';

const here = dirname(fileURLToPath(import.meta.url));
const palettesCSS = readFileSync(resolve(here, 'palettes.css'), 'utf8');

describe('theme palette catalog', () => {
  it('ships all 14 paired palettes with Nord keeping the nordic stored ID', () => {
    expect(themeIDs).toEqual([
      'graphite',
      'cobalt',
      'crimson',
      'stone',
      'evergreen',
      'tokyo-night',
      'catppuccin',
      'nordic',
      'starship',
      'retro-82',
      'lumon',
      'jade-horse',
      'hackerman',
      'ethereal',
    ]);
    expect(themeNames.nordic).toBe('Nord');
    expect(Object.values(themeNames)).not.toContain('Nordic Frost');
  });

  it('defines matching CSS light-dark token blocks for every palette', () => {
    const blocks = [...palettesCSS.matchAll(/([^{}]+)\{([^{}]*--bg-canvas[^{}]*)\}/g)];
    const defaultTokens = [...(blocks[0]?.[2] ?? '').matchAll(/--([a-z-]+):/g)].map((m) => m[1]).sort();
    expect(defaultTokens.length).toBeGreaterThan(20);

    for (const id of themeIDs) {
      if (id === 'graphite') continue;
      const selector = `:root[data-theme="${id}"], [data-palette-preview="${id}"]`;
      const block = blocks.find((b) => b[1]?.trim() === selector);
      expect(block, `missing CSS block for ${id}`).toBeDefined();
      const tokens = [...(block?.[2] ?? '').matchAll(/--([a-z-]+):/g)].map((m) => m[1]).sort();
      expect(tokens, `token mismatch for ${id}`).toEqual(defaultTokens);
      expect(block?.[2], `${id} tokens must use light-dark()`).toContain('light-dark(');
    }
  });
});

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

  it.each(themeIDs)('recognizes the %s palette in light, dark and system modes', (theme) => {
    expect(resolveAppearance(JSON.stringify({ theme, mode: 'light', surface: 'hybrid' }), true))
      .toEqual({ theme, mode: 'light', surface: 'hybrid' });
    expect(resolveAppearance(JSON.stringify({ theme, mode: 'dark', surface: 'hybrid' }), false))
      .toEqual({ theme, mode: 'dark', surface: 'hybrid' });
    expect(resolveAppearance(JSON.stringify({ theme, mode: 'system', surface: 'hybrid' }), false))
      .toEqual({ theme, mode: 'light', surface: 'hybrid' });
    expect(resolveAppearance(JSON.stringify({ theme, mode: 'system', surface: 'hybrid' }), true))
      .toEqual({ theme, mode: 'dark', surface: 'hybrid' });
  });

  it.each(['not JSON', 'null', '[]', '{"theme":"invalid","mode":"invalid","surface":"invalid"}'])(
    'uses defaults for an invalid cache value %s', (stored) => {
      expect(resolveAppearance(stored, false)).toEqual({ theme: 'graphite', mode: 'light', surface: 'inset' });
    },
  );
});
