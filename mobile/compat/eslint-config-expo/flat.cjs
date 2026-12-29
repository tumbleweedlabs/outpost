// Isolated compatibility boundary for eslint-config-expo (~58.0.4) and
// @typescript-eslint (8.x) while mobile/ compiles with Go-native
// typescript@7.1.2.
//
// @typescript-eslint/* declares peer `typescript@>=4.8.4 <6.1.0`, so npm nests
// both @typescript-eslint/* and this boundary's typescript@6.0.3 under
// eslint-config-expo/node_modules/. Two hoisted helper packages in
// mobile/node_modules/ need to resolve into that isolated boundary:
//   1. `ts-api-utils` (peer `typescript@>=4.8.4`) would otherwise load root
//      typescript@7.1.2, which no longer exposes classic `ts.TypeFlags` APIs.
//   2. `eslint-module-utils` (used by `eslint-plugin-import` to parse imported
//      TS modules) resolves `'@typescript-eslint/parser'` by bare package name.
//
// Register a narrowly scoped Node 26 `module.registerHooks` resolver for those
// two hoisted ESLint helpers, leaving mobile/'s primary typescript@7.1.2
// compiler and runtime untouched.
const nodeModule = require('node:module');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

if (typeof nodeModule.registerHooks !== 'function') {
  throw new Error(
    `mobile/compat/eslint-config-expo/flat.cjs requires Node.js with module.registerHooks (see repo .node-version, Node 26); running ${process.version}.`,
  );
}

const HOOK_KEY = Symbol.for('outpost.mobileEslintCompatTsHook');
if (!globalThis[HOOK_KEY]) {
  const expoConfigPkgPath = require.resolve('eslint-config-expo/package.json', { paths: [__dirname] });
  const compatPaths = [path.dirname(expoConfigPkgPath), __dirname];
  const compatTsPath = require.resolve('typescript', { paths: compatPaths });
  const compatTs = require(compatTsPath);
  if (typeof compatTs?.TypeFlags !== 'object') {
    throw new Error(
      `mobile/compat/eslint-config-expo/flat.cjs expected classic TypeScript compiler API at ${compatTsPath} (got version ${compatTs?.version ?? 'unknown'}).`,
    );
  }
  const compatTsUrl = pathToFileURL(compatTsPath).href;
  const compatParserUrl = pathToFileURL(
    require.resolve('@typescript-eslint/parser', { paths: compatPaths }),
  ).href;

  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (typeof context.parentURL === 'string') {
        if (
          specifier === 'typescript' &&
          context.parentURL.includes('/node_modules/ts-api-utils/')
        ) {
          return { url: compatTsUrl, shortCircuit: true };
        }
        if (
          specifier === '@typescript-eslint/parser' &&
          context.parentURL.includes('/node_modules/eslint-module-utils/')
        ) {
          return { url: compatParserUrl, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
  });
  globalThis[HOOK_KEY] = true;
}

module.exports = require('eslint-config-expo/flat');
