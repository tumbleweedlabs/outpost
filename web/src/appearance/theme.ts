export const themeNames = {
  graphite: 'Graphite',
  cobalt: 'Cobalt',
  crimson: 'Crimson Studio',
  stone: 'Stone',
  evergreen: 'Evergreen',
  'tokyo-night': 'Tokyo Night',
  catppuccin: 'Catppuccin',
  nordic: 'Nord',
  starship: 'Starship',
  'retro-82': 'Retro 82',
  lumon: 'Lumon',
  'jade-horse': 'Jade Horse',
  hackerman: 'Hackerman',
  ethereal: 'Ethereal',
} as const;

export type ThemeId = keyof typeof themeNames;
export const themeIDs = Object.keys(themeNames);
export type ModePref = 'light' | 'dark' | 'system';
export type ShellVariant = 'inset' | 'hybrid' | 'flat';

export interface Appearance {
  theme: ThemeId;
  mode: ModePref;
  surface: ShellVariant;
}

export const appearanceKey = 'outpost.appearance';
export const schemeQuery = '(prefers-color-scheme: dark)';

// This function also runs inline before the browser paints the SPA.
// Its arguments supply everything it needs without importing any modules.
export function bootstrapAppearance(
  root: Pick<HTMLElement, 'dataset'>, read: () => string | null, systemDark: boolean,
  palettes: readonly string[],
): Appearance {
  let stored: Partial<Appearance> | null = null;
  try {
    stored = JSON.parse(read() ?? 'null');
  } catch {
    // Storage may be unavailable or contain an older, unreadable value.
  }

  const theme = stored?.theme && palettes.includes(stored.theme) ? stored.theme : 'graphite';
  const mode = stored?.mode === 'light' || stored?.mode === 'dark' ? stored.mode : 'system';
  const surface = stored?.surface === 'hybrid' || stored?.surface === 'flat' ? stored.surface : 'inset';
  root.dataset.theme = theme;
  root.dataset.mode = mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
  root.dataset.surface = surface;
  return { theme, mode, surface };
}

export function resolveAppearance(stored: string | null, systemDark: boolean) {
  const root = { dataset: {} as DOMStringMap };
  bootstrapAppearance(root, () => stored, systemDark, themeIDs);
  return root.dataset;
}
