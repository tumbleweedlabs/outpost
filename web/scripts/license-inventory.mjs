import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const VITE_LICENSE_INVENTORY_ASSET = '.vite/third-party-licenses.json';
export const PREBUILT_LICENSE_INVENTORY_REL_PATH = join(
  'build',
  '.vite',
  'third-party-licenses.json',
);

export function isPrebuiltEnabled(env = process.env) {
  const raw = String(env?.OUTPOST_PREBUILT ?? '').trim();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

const inNodeModulesRE = /(?:^|[\\/])node_modules(?:[\\/]|$)/;
const licenseFilePatterns = [/^license/i, /^licence/i, /^copying/i];

function isInNodeModules(id) {
  return inNodeModulesRE.test(id);
}

function isNodeModulesPackageRoot(pkgDir) {
  const parent = dirname(pkgDir);
  if (basename(parent) === 'node_modules') {
    return !basename(pkgDir).startsWith('@');
  }
  return basename(parent).startsWith('@') && basename(dirname(parent)) === 'node_modules';
}

function tryReadPackageJson(pkgPath) {
  try {
    if (!statSync(pkgPath).isFile()) return null;
    const raw = readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function findNearestPackageData(startDir, cache) {
  const visited = [];
  let dir = startDir;
  while (dir) {
    if (cache.has(dir)) {
      const cached = cache.get(dir);
      for (const v of visited) cache.set(v, cached);
      return cached;
    }
    visited.push(dir);
    const data = tryReadPackageJson(join(dir, 'package.json'));
    if (data) {
      const found = { dir, data };
      for (const v of visited) cache.set(v, found);
      return found;
    }
    const next = dirname(dir);
    if (next === dir) break;
    dir = next;
  }
  for (const v of visited) cache.set(v, null);
  return null;
}

function findNearestMainPackageData(startDir, cache) {
  const nearest = findNearestPackageData(startDir, cache);
  if (!nearest) return null;
  if (isInNodeModules(nearest.dir) && !isNodeModulesPackageRoot(nearest.dir)) {
    return findNearestMainPackageData(dirname(nearest.dir), cache);
  }
  if (nearest.data.name) return nearest;
  return findNearestMainPackageData(dirname(nearest.dir), cache);
}

function findLicenseFile(pkgDir) {
  const matched = readdirSync(pkgDir).find((file) =>
    licenseFilePatterns.some((re) => re.test(file)),
  );
  return matched ? join(pkgDir, matched) : null;
}

/**
 * Collects third-party license inventory entries from a Vite/Rollup output
 * bundle matching Vite's built-in `vite:license` plugin format.
 */
export function collectBundledLicenseEntries(bundle) {
  const packageCache = new Map();
  const licenses = {};
  for (const file of Object.keys(bundle)) {
    const chunk = bundle[file];
    if (!chunk || chunk.type === 'asset') continue;
    for (const moduleId of chunk.moduleIds ?? []) {
      if (moduleId.startsWith('\0') || !isInNodeModules(moduleId)) continue;
      const cleanId = moduleId.split('?')[0] ?? moduleId;
      const pkgData = findNearestMainPackageData(dirname(cleanId), packageCache);
      if (!pkgData) continue;
      const { name, version = '0.0.0', license } = pkgData.data;
      const key = `${name}@${version}`;
      if (licenses[key]) continue;
      const entry = { name, version };
      if (typeof license === 'string' && license.trim()) {
        entry.identifier = license.trim();
      }
      const licenseFile = findLicenseFile(pkgData.dir);
      if (licenseFile) {
        entry.text = readFileSync(licenseFile, 'utf8').trim();
      }
      licenses[key] = entry;
    }
  }
  const sortedKeys = Object.keys(licenses).sort();
  return sortedKeys.map((key) => licenses[key]);
}

/**
 * Vite build plugin that emits the machine-readable JSON license inventory into
 * `build/.vite/third-party-licenses.json` (excluded from Go's `//go:embed build`)
 * while leaving Vite's built-in `build.license` (`third-party-licenses.md`)
 * completely untouched.
 */
export function thirdPartyLicenseJson() {
  let licenseOption = false;
  return {
    name: 'outpost-third-party-license-json',
    apply: 'build',
    configResolved(config) {
      licenseOption = config.build.license;
    },
    generateBundle(_options, bundle) {
      if (licenseOption === false) return;
      const configuredFileName = typeof licenseOption === 'object' ? licenseOption.fileName : '';
      if (configuredFileName === VITE_LICENSE_INVENTORY_ASSET) return;
      const entries = collectBundledLicenseEntries(bundle);
      this.emitFile({
        type: 'asset',
        fileName: VITE_LICENSE_INVENTORY_ASSET,
        source: JSON.stringify(entries, null, 2) + '\n',
      });
    },
  };
}

/**
 * Loads bundled third-party license entries from the pre-emitted
 * `build/.vite/third-party-licenses.json` inventory when present, failing
 * closed in OUTPOST_PREBUILT mode if missing, and falling back to an
 * in-process Vite build for standalone local invocations.
 */
export async function loadBundledLicenses({
  webRoot,
  isFirstParty,
  prebuiltPath,
  env = process.env,
  logLevel = 'warn',
  buildFn = null,
}) {
  const inventoryPath = prebuiltPath ?? join(webRoot, PREBUILT_LICENSE_INVENTORY_REL_PATH);
  if (existsSync(inventoryPath)) {
    const parsed = JSON.parse(readFileSync(inventoryPath, 'utf8'));
    if (!Array.isArray(parsed)) {
      throw new Error(`Pre-emitted license inventory at ${inventoryPath} is not a JSON array`);
    }
    const bundled = parsed.filter((dep) => !isFirstParty(dep));
    if (bundled.length === 0) {
      throw new Error(
        `Pre-emitted license inventory at ${inventoryPath} did not report any bundled licenses`,
      );
    }
    return { bundled, source: 'prebuilt', path: inventoryPath };
  }

  if (isPrebuiltEnabled(env)) {
    throw new Error(
      `OUTPOST_PREBUILT is set but ${inventoryPath} is missing; run 'npm --prefix web run build' or extract prebuilt web metadata`,
    );
  }

  const runBuild = buildFn ?? (await import('vite')).build;
  const fileName = 'third-party-licenses.json';
  const output = await runBuild({
    root: webRoot,
    logLevel,
    build: { write: false, license: { fileName } },
  });
  const manifest = [output]
    .flat()
    .flatMap((item) => item.output)
    .find((file) => file.type === 'asset' && file.fileName === fileName);
  const parsed = JSON.parse(String(manifest?.source ?? '[]'));
  if (!Array.isArray(parsed)) {
    throw new Error('Vite license output is not a JSON array');
  }
  const bundled = parsed.filter((dep) => !isFirstParty(dep));
  if (bundled.length === 0) {
    throw new Error('Vite did not report any bundled licenses');
  }
  return { bundled, source: 'build', path: null };
}
