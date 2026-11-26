import { createRequire } from 'node:module';
import { build } from 'vite';

// ADR-0001. Anything outside this set needs an explicit license review.
// OFL-1.1 covers the fonts distributed with their bundled attribution.
// MPL-2.0 requires corresponding source links for minified browser assets.
const allowed = new Set(['Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'MIT', 'OFL-1.1']);
const fileName = 'third-party-licenses.json';
const output = await build({
  logLevel: 'warn',
  build: { write: false, license: { fileName } },
});
const manifest = [output].flat().flatMap((item) => item.output)
  .find((file) => file.type === 'asset' && file.fileName === fileName);
const bundled = JSON.parse(String(manifest?.source ?? '[]'));
if (bundled.length === 0) throw new Error('Vite did not report any bundled licenses');

const require = createRequire(import.meta.url);
// Tailwind's compiler emits framework CSS through a Vite plugin. That CSS is
// distributed, but the compiler is absent from Vite's JS module inventory.
const tailwind = require('tailwindcss/package.json');
const dependencies = [...bundled, { ...tailwind, identifier: tailwind.license }];
for (const { name, version, identifier } of dependencies) {
  if (!allowed.has(identifier)) {
    console.error(`${name}@${version}: ${identifier || 'unknown license'} requires review under ADR-0001`);
    process.exitCode = 1;
  }
}
if (!process.exitCode) console.log(`Checked ${dependencies.length} bundled web dependency licenses`);
