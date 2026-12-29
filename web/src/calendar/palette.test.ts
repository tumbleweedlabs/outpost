import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { calendarPalette, nextCalendarColor } from './palette';

type RGB = [number, number, number];

const hex = (value: string): RGB =>
  [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16) / 255) as RGB;
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const fromLinear = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function toOklab([r, g, b]: RGB): RGB {
  const [lr, lg, lb] = [toLinear(r), toLinear(g), toLinear(b)];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function fromOklab([L, a, b]: RGB): RGB {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((c) => Math.min(1, Math.max(0, fromLinear(c)))) as RGB;
}

const here = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(resolve(here, path), 'utf8');

// The event card tint from calendar.css: the Calendar colour with its
// lightness clamped, mixed into the canvas at rest and on hover.
function cardTint() {
  const css = read('calendar.css');
  const clamp = css.match(
    /--calendar-tint: oklch\(from var\(--calendar-color\) clamp\(([\d.]+), l, ([\d.]+)\) c h\)/,
  );
  const shares = [
    ...css.matchAll(/color-mix\(in oklab, var\(--calendar-tint\) (\d+)%, var\(--bg-canvas\)\)/g),
  ].map((match) => Number(match[1]) / 100);
  if (!clamp?.[1] || !clamp[2] || shares.length < 2)
    throw new Error('calendar.css no longer has the event tint this test reads');
  return { low: Number(clamp[1]), high: Number(clamp[2]), shares };
}

// color-mix(in oklab, oklch(from color clamp(low, l, high) c h) share, base)
function mix(color: string, share: number, base: string, low: number, high: number): RGB {
  const [c, k] = [toOklab(hex(color)), toOklab(hex(base))];
  c[0] = Math.min(high, Math.max(low, c[0]));
  return fromOklab([0, 1, 2].map((i) => c[i]! * share + k[i]! * (1 - share)) as RGB);
}

const luminance = ([r, g, b]: RGB) =>
  0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
const contrast = (a: RGB, b: RGB) => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

// Every theme in palettes.css, as light and dark token values.
type Theme = { name: string; canvas: string; text: Record<'primary' | 'secondary', string> };
function themes(): Theme[] {
  const css = read('../appearance/palettes.css');
  const blocks = [...css.matchAll(/([^{}]+)\{([^{}]*--bg-canvas[^{}]*)\}/g)];
  expect(blocks.length).toBeGreaterThan(1);
  return blocks.flatMap((block): Theme[] => {
    const selector = (block[1] ?? '').trim();
    const body = block[2] ?? '';
    const token = (name: string): [string, string] => {
      const match = body.match(
        new RegExp(`--${name}: light-dark\\((#[0-9a-f]{6}), (#[0-9a-f]{6})\\)`, 'i'),
      );
      if (!match?.[1] || !match[2]) throw new Error(`${selector} has no hex light-dark ${name}`);
      return [match[1], match[2]];
    };
    const [canvas, primary, secondary] = [
      token('bg-canvas'),
      token('text-primary'),
      token('text-secondary'),
    ];
    return [0, 1].map((i) => ({
      name: `${selector} ${i ? 'dark' : 'light'}`,
      canvas: canvas[i] as string,
      text: { primary: primary[i] as string, secondary: secondary[i] as string },
    }));
  });
}

describe('calendar palette', () => {
  it('picks the first unused colour, then cycles', () => {
    expect(nextCalendarColor([])).toBe('#3b82f6');
    expect(nextCalendarColor(['#3B82F6', '#ea580c'])).toBe('#16a34a');
    const all = calendarPalette.map(({ color }) => color);
    expect(new Set(all).size).toBe(all.length);
    expect(nextCalendarColor(all)).toBe(all[0]);
  });

  it('keeps event text readable on every tint in every theme', () => {
    const { low, high, shares } = cardTint();
    // The palette, plus custom colours at the extremes the picker allows.
    const colors = [
      ...calendarPalette,
      ...['#000000', '#ffffff', '#ffff00', '#00ffff', '#0000ff', '#ff00ff', '#808080'].map(
        (color) => ({ color, name: color }),
      ),
    ];
    const failures: string[] = [];
    for (const theme of themes()) {
      for (const { color, name } of colors) {
        for (const share of shares) {
          const background = mix(color, share, theme.canvas, low, high);
          for (const [role, text] of Object.entries(theme.text)) {
            const ratio = contrast(hex(text), background);
            if (ratio < 4.5)
              failures.push(
                `${theme.name}: ${role} on ${name} ${Math.round(share * 100)}% is ${ratio.toFixed(2)}`,
              );
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });
});
