import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkWebLicenses,
  collectFirstPartyPackages,
  isFirstPartyPackage,
} from './check-licenses.mjs';
import { exportWebLicenses } from './export-licenses.mjs';
import {
  PREBUILT_LICENSE_INVENTORY_REL_PATH,
  VITE_LICENSE_INVENTORY_ASSET,
  thirdPartyLicenseJson,
} from './license-inventory.mjs';

const tempDirs = [];

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'outpost-licenses-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'web'), { recursive: true });
  mkdirSync(join(dir, 'packages', 'api-client'), { recursive: true });
  mkdirSync(join(dir, 'packages', 'public-vendor'), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('first-party local file: package detection for license checks', () => {
  it('treats private local file: packages as first-party and keeps non-private or registry packages as third-party', () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, 'packages', 'api-client', 'package.json'),
      JSON.stringify({ name: '@outpost/api-client', version: '0.0.0', private: true }),
    );
    writeFileSync(
      join(repo, 'packages', 'public-vendor', 'package.json'),
      JSON.stringify({ name: 'vendored-lib', version: '1.2.3', license: 'MIT' }),
    );
    writeFileSync(
      join(repo, 'web', 'package.json'),
      JSON.stringify({
        name: 'outpost-web',
        private: true,
        dependencies: {
          '@outpost/api-client': 'file:../packages/api-client',
          'vendored-lib': 'file:../packages/public-vendor',
          react: '19.3.1',
        },
      }),
    );

    const firstParty = collectFirstPartyPackages(join(repo, 'web'));
    expect(isFirstPartyPackage({ name: '@outpost/api-client', version: '0.0.0' }, firstParty)).toBe(
      true,
    );
    expect(isFirstPartyPackage({ name: '@outpost/api-client', version: '1.0.0' }, firstParty)).toBe(
      false,
    );
    expect(isFirstPartyPackage({ name: 'vendored-lib', version: '1.2.3' }, firstParty)).toBe(false);
    expect(isFirstPartyPackage({ name: 'react', version: '19.3.1' }, firstParty)).toBe(false);
  });
});

function makeViteFixture() {
  const root = mkdtempSync(join(tmpdir(), 'outpost-vite-licenses-'));
  tempDirs.push(root);

  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'alpha-lib', 'subpath'), { recursive: true });
  mkdirSync(join(root, 'node_modules', '@scope', 'beta-lib'), { recursive: true });

  writeFileSync(
    join(root, 'node_modules', 'alpha-lib', 'package.json'),
    JSON.stringify({
      name: 'alpha-lib',
      version: '1.2.3',
      license: 'MIT',
      main: './subpath/index.js',
    }),
  );
  // Subpath package.json without name (e.g. dual-package {"type":"module"}) must resolve to parent package root.
  writeFileSync(
    join(root, 'node_modules', 'alpha-lib', 'subpath', 'package.json'),
    JSON.stringify({ type: 'module' }),
  );
  writeFileSync(
    join(root, 'node_modules', 'alpha-lib', 'subpath', 'index.js'),
    'export const alpha = () => "alpha";\n',
  );
  writeFileSync(
    join(root, 'node_modules', 'alpha-lib', 'LICENSE'),
    'MIT License\nCopyright (c) Alpha\n',
  );

  writeFileSync(
    join(root, 'node_modules', '@scope', 'beta-lib', 'package.json'),
    JSON.stringify({
      name: '@scope/beta-lib',
      version: '2.0.0',
      license: 'Apache-2.0',
      main: './index.js',
    }),
  );
  writeFileSync(
    join(root, 'node_modules', '@scope', 'beta-lib', 'index.js'),
    'export const beta = () => "beta";\n',
  );
  writeFileSync(
    join(root, 'node_modules', '@scope', 'beta-lib', 'COPYING'),
    'Apache License 2.0\nCopyright (c) Beta\n',
  );

  writeFileSync(
    join(root, 'index.html'),
    '<!doctype html><html><body><script type="module" src="/src/main.js"></script></body></html>\n',
  );
  writeFileSync(
    join(root, 'src', 'main.js'),
    'import { alpha } from "alpha-lib";\nimport { beta } from "@scope/beta-lib";\nconsole.log(alpha(), beta());\n',
  );
  return root;
}

function getEmittedAsset(output, fileName) {
  const asset = [output]
    .flat()
    .flatMap((item) => item.output)
    .find((file) => file.type === 'asset' && file.fileName === fileName);
  return asset ? String(asset.source) : null;
}

describe('Vite production build license inventory plugin', () => {
  it('preserves third-party-licenses.md untouched while emitting matching .vite/third-party-licenses.json', async () => {
    const root = makeViteFixture();

    const baselineMdOutput = await build({
      root,
      configFile: false,
      logLevel: 'silent',
      build: { write: false, license: { fileName: 'third-party-licenses.md' } },
    });
    const baselineJsonOutput = await build({
      root,
      configFile: false,
      logLevel: 'silent',
      build: { write: false, license: { fileName: 'third-party-licenses.json' } },
    });
    const combinedOutput = await build({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [thirdPartyLicenseJson()],
      build: { write: false, license: { fileName: 'third-party-licenses.md' } },
    });

    const baselineMd = getEmittedAsset(baselineMdOutput, 'third-party-licenses.md');
    const combinedMd = getEmittedAsset(combinedOutput, 'third-party-licenses.md');
    expect(combinedMd).toBeTruthy();
    expect(combinedMd).toBe(baselineMd);

    const baselineJson = JSON.parse(
      getEmittedAsset(baselineJsonOutput, 'third-party-licenses.json') ?? 'null',
    );
    const emittedJson = JSON.parse(
      getEmittedAsset(combinedOutput, VITE_LICENSE_INVENTORY_ASSET) ?? 'null',
    );
    expect(emittedJson).toEqual(baselineJson);
    expect(emittedJson).toHaveLength(2);
    expect(emittedJson.map((entry) => `${entry.name}@${entry.version}`)).toEqual([
      '@scope/beta-lib@2.0.0',
      'alpha-lib@1.2.3',
    ]);
  });
});

function makeWebLicenseWorkspace({ withPrebuilt = false, prebuiltEntries = null } = {}) {
  const repo = makeTempRepo();
  const webRoot = join(repo, 'web');

  writeFileSync(
    join(repo, 'packages', 'api-client', 'package.json'),
    JSON.stringify({ name: '@outpost/api-client', version: '0.0.0', private: true }),
  );
  writeFileSync(
    join(webRoot, 'package.json'),
    JSON.stringify({
      name: 'outpost-web',
      private: true,
      dependencies: {
        '@outpost/api-client': 'file:../packages/api-client',
        'alpha-lib': '1.2.3',
        'pdfjs-dist': '6.5.438',
      },
      devDependencies: {
        tailwindcss: '4.3.5',
      },
    }),
  );
  writeFileSync(
    join(webRoot, 'package-lock.json'),
    JSON.stringify({
      name: 'outpost-web',
      lockfileVersion: 3,
      packages: {
        'node_modules/alpha-lib': { version: '1.2.3' },
      },
    }),
  );

  // Installed node_modules fixtures for alpha-lib, tailwindcss, and pdfjs-dist
  mkdirSync(join(webRoot, 'node_modules', 'alpha-lib'), { recursive: true });
  writeFileSync(
    join(webRoot, 'node_modules', 'alpha-lib', 'package.json'),
    JSON.stringify({ name: 'alpha-lib', version: '1.2.3', license: 'MIT' }),
  );
  writeFileSync(join(webRoot, 'node_modules', 'alpha-lib', 'NOTICE'), 'Alpha Notice Text\n');

  mkdirSync(join(webRoot, 'node_modules', 'tailwindcss'), { recursive: true });
  writeFileSync(
    join(webRoot, 'node_modules', 'tailwindcss', 'package.json'),
    JSON.stringify({ name: 'tailwindcss', version: '4.3.5', license: 'MIT' }),
  );
  writeFileSync(join(webRoot, 'node_modules', 'tailwindcss', 'LICENSE'), 'Tailwind MIT License\n');

  for (const sub of ['cmaps', 'iccs', 'standard_fonts', 'wasm']) {
    mkdirSync(join(webRoot, 'node_modules', 'pdfjs-dist', sub), { recursive: true });
  }
  writeFileSync(
    join(webRoot, 'node_modules', 'pdfjs-dist', 'package.json'),
    JSON.stringify({ name: 'pdfjs-dist', version: '6.5.438', license: 'Apache-2.0' }),
  );
  writeFileSync(
    join(webRoot, 'node_modules', 'pdfjs-dist', 'cmaps', 'LICENSE'),
    'Adobe CMap License\n',
  );
  // Excluded Liberation and quickjs notices must stay filtered out.
  writeFileSync(
    join(webRoot, 'node_modules', 'pdfjs-dist', 'standard_fonts', 'LICENSE_LIBERATION'),
    'GPL Liberation\n',
  );

  if (withPrebuilt) {
    const entries = prebuiltEntries ?? [
      { name: '@outpost/api-client', version: '0.0.0' },
      {
        name: 'alpha-lib',
        version: '1.2.3',
        identifier: 'MIT',
        text: 'MIT License\nCopyright Alpha',
      },
    ];
    mkdirSync(join(webRoot, 'build', '.vite'), { recursive: true });
    writeFileSync(
      join(webRoot, PREBUILT_LICENSE_INVENTORY_REL_PATH),
      JSON.stringify(entries, null, 2) + '\n',
    );
    writeFileSync(
      join(webRoot, 'build', 'third-party-licenses.md'),
      '# Licenses\n\n## alpha-lib - 1.2.3 (MIT)\n\nMIT License\nCopyright Alpha\n',
    );
  }

  return webRoot;
}

function fakeViteBuild(entries) {
  return vi.fn(async () => ({
    output: [
      {
        type: 'asset',
        fileName: 'third-party-licenses.json',
        source: JSON.stringify(entries, null, 2),
      },
    ],
  }));
}

describe('check-licenses.mjs prebuilt JSON consumption and standalone fallback', () => {
  it('consumes pre-emitted build/.vite/third-party-licenses.json without invoking Vite build', async () => {
    const webRoot = makeWebLicenseWorkspace({ withPrebuilt: true });
    const mdBefore = readFileSync(join(webRoot, 'build', 'third-party-licenses.md'), 'utf8');
    const buildFn = fakeViteBuild([]);

    const result = await checkWebLicenses({ webRoot, env: { OUTPOST_PREBUILT: '1' }, buildFn });
    expect(buildFn).not.toHaveBeenCalled();
    expect(result.source).toBe('prebuilt');
    expect(result.disallowed).toEqual([]);
    expect(result.dependencies.map((d) => d.name)).toEqual(['alpha-lib', 'tailwindcss']);
    expect(readFileSync(join(webRoot, 'build', 'third-party-licenses.md'), 'utf8')).toBe(mdBefore);
  });

  it('flags disallowed licenses from pre-emitted JSON without invoking Vite build', async () => {
    const webRoot = makeWebLicenseWorkspace({
      withPrebuilt: true,
      prebuiltEntries: [
        { name: 'gpl-lib', version: '1.0.0', identifier: 'GPL-3.0-only', text: 'GPL' },
      ],
    });
    const buildFn = fakeViteBuild([]);

    const result = await checkWebLicenses({ webRoot, env: {}, buildFn });
    expect(buildFn).not.toHaveBeenCalled();
    expect(result.source).toBe('prebuilt');
    expect(result.disallowed).toHaveLength(1);
    expect(result.disallowed[0].name).toBe('gpl-lib');
  });

  it('fails closed when OUTPOST_PREBUILT=1 and pre-emitted JSON is missing', async () => {
    const webRoot = makeWebLicenseWorkspace({ withPrebuilt: false });
    const buildFn = fakeViteBuild([
      { name: 'alpha-lib', version: '1.2.3', identifier: 'MIT', text: 'MIT' },
    ]);

    await expect(
      checkWebLicenses({ webRoot, env: { OUTPOST_PREBUILT: '1' }, buildFn }),
    ).rejects.toThrow(/third-party-licenses\.json/);
    expect(buildFn).not.toHaveBeenCalled();
  });

  it('falls back cleanly to an in-process Vite build when standalone and pre-emitted JSON is absent', async () => {
    const webRoot = makeWebLicenseWorkspace({ withPrebuilt: false });
    const buildFn = fakeViteBuild([
      { name: '@outpost/api-client', version: '0.0.0' },
      { name: 'alpha-lib', version: '1.2.3', identifier: 'MIT', text: 'MIT' },
    ]);

    const result = await checkWebLicenses({ webRoot, env: {}, buildFn });
    expect(buildFn).toHaveBeenCalledTimes(1);
    expect(result.source).toBe('build');
    expect(result.disallowed).toEqual([]);
    expect(result.dependencies.map((d) => d.name)).toEqual(['alpha-lib', 'tailwindcss']);
  });
});

describe('export-licenses.mjs prebuilt JSON consumption and standalone fallback', () => {
  it('consumes pre-emitted JSON without triggering a Vite build and exports dependencies, notices, and PDF resources', async () => {
    const webRoot = makeWebLicenseWorkspace({ withPrebuilt: true });
    const outPath = join(webRoot, 'export.json');
    const buildFn = fakeViteBuild([]);

    const result = await exportWebLicenses({
      webRoot,
      outPath,
      env: { OUTPOST_PREBUILT: '1' },
      buildFn,
    });
    expect(buildFn).not.toHaveBeenCalled();
    expect(result.source).toBe('prebuilt');

    const exported = JSON.parse(readFileSync(outPath, 'utf8'));
    expect(exported.dependencies.map((d) => d.name)).toEqual(['alpha-lib', 'tailwindcss']);
    expect(exported.dependencies[0].notices).toEqual([
      { file_name: 'NOTICE', text: 'Alpha Notice Text\n' },
    ]);
    expect(exported.resources).toEqual([
      {
        package: 'pdfjs-dist',
        version: '6.5.438',
        path: 'cmaps/LICENSE',
        text: 'Adobe CMap License\n',
      },
    ]);
  });

  it('fails closed when OUTPOST_PREBUILT=1 and pre-emitted JSON is missing', async () => {
    const webRoot = makeWebLicenseWorkspace({ withPrebuilt: false });
    const outPath = join(webRoot, 'export.json');
    const buildFn = fakeViteBuild([
      { name: 'alpha-lib', version: '1.2.3', identifier: 'MIT', text: 'MIT' },
    ]);

    await expect(
      exportWebLicenses({ webRoot, outPath, env: { OUTPOST_PREBUILT: '1' }, buildFn }),
    ).rejects.toThrow(/third-party-licenses\.json/);
    expect(buildFn).not.toHaveBeenCalled();
  });

  it('falls back cleanly to an in-process Vite build when standalone and pre-emitted JSON is absent', async () => {
    const webRoot = makeWebLicenseWorkspace({ withPrebuilt: false });
    const outPath = join(webRoot, 'export.json');
    const buildFn = fakeViteBuild([
      { name: '@outpost/api-client', version: '0.0.0' },
      { name: 'alpha-lib', version: '1.2.3', identifier: 'MIT', text: 'MIT Fallback' },
    ]);

    const result = await exportWebLicenses({ webRoot, outPath, env: {}, buildFn });
    expect(buildFn).toHaveBeenCalledTimes(1);
    expect(result.source).toBe('build');

    const exported = JSON.parse(readFileSync(outPath, 'utf8'));
    expect(exported.dependencies[0]).toMatchObject({
      name: 'alpha-lib',
      version: '1.2.3',
      license: 'MIT',
      license_text: 'MIT Fallback',
    });
  });
});

describe('Docker build context includes web/scripts/license-inventory.mjs for vite.config.ts', () => {
  it('allows and copies web/scripts/license-inventory.mjs in .dockerignore and Dockerfile', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const dockerignore = readFileSync(join(repoRoot, '.dockerignore'), 'utf8');
    const dockerfile = readFileSync(join(repoRoot, 'Dockerfile'), 'utf8');

    expect(dockerignore).toMatch(/^!web\/scripts\/$/m);
    expect(dockerignore).toMatch(/^!web\/scripts\/license-inventory\.mjs$/m);
    expect(dockerfile).toMatch(
      /COPY\s+web\/scripts\/license-inventory\.mjs\s+\.\/scripts\/license-inventory\.mjs/,
    );
  });
});
