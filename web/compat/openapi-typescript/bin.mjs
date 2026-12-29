#!/usr/bin/env node
// Isolated compatibility entrypoint for openapi-typescript@7.13.0.
// openapi-typescript@7.13.0 requires TypeScript 5's classic programmatic
// compiler API (ts.factory / ts.createPrinter) and declares peer
// `typescript@^5.x`, whereas web/ compiles with Go-native typescript@7.1.2.
// Keeping openapi-typescript + typescript@5.9.3 inside this private dev-only
// package preserves ordinary `npm ci` and keeps web/node_modules/.bin/tsc on
// native typescript@7.1.2 without downgrading or bypassing peer checks.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const manifestPath = require.resolve('openapi-typescript/package.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const cliRel = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin['openapi-typescript'];
await import(pathToFileURL(resolve(dirname(manifestPath), cliRel)).href);
