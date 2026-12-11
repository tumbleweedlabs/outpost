import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildBoxedOutpostSVG } from '../shell/outpost-mark';

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = resolve(here, '../../public');

describe('Outpost brand assets and favicon SVG', () => {
  it('builds a boxed lookout SVG embedding the active palette colors', () => {
    const svg = buildBoxedOutpostSVG({
      bg: 'rgb(28, 31, 39)',
      border: 'rgba(255, 255, 255, 0.14)',
      ink: 'rgb(241, 243, 247)',
      accent: 'rgb(255, 159, 10)',
    });
    expect(svg).toContain('viewBox="0 0 32 32"');
    expect(svg).toContain('fill="rgb(28, 31, 39)"');
    expect(svg).toContain('stroke="rgba(255, 255, 255, 0.14)"');
    expect(svg).toContain('fill="rgb(241, 243, 247)"');
    expect(svg).toContain('fill="rgb(255, 159, 10)"');
  });

  it('ships a static boxed favicon SVG with warm firelight defaults and dark-mode support', () => {
    const svg = readFileSync(resolve(publicDir, 'favicon.svg'), 'utf8');
    expect(svg).toContain('viewBox="0 0 32 32"');
    expect(svg).toContain('prefers-color-scheme: dark');
    expect(svg).toContain('#f59e0b');
  });

  it('ships a 192x192 PNG icon for desktop notifications and touch icons', () => {
    const png = readFileSync(resolve(publicDir, 'icon-192.png'));
    // Verify PNG signature and IHDR width/height bytes (big-endian at offsets 16..23).
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(png.readUInt32BE(16)).toBe(192);
    expect(png.readUInt32BE(20)).toBe(192);
  });
});
