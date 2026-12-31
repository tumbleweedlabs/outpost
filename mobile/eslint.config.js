const { defineConfig } = require('eslint/config');
const expoConfig = require('@outpost/mobile-eslint-compat/flat');
const noRemoveClippedSubviews = require('./eslint-rules/no-remove-clipped-subviews');
const noRawPrimitives = require('./eslint-rules/no-raw-primitives');

const outpostPlugin = {
  rules: {
    'no-remove-clipped-subviews': noRemoveClippedSubviews,
    'no-raw-primitives': noRawPrimitives,
  },
};

const PROD_NO_TEST_HARNESS_PATHS = [
  {
    name: './test-harness',
    message:
      'Production modules must not import or re-export test-harness (which pulls in node-sqlite-adapter).',
  },
  {
    name: './runtime/test-harness',
    message:
      'Production modules must not import or re-export runtime/test-harness (which pulls in node-sqlite-adapter).',
  },
  {
    name: '@/core/runtime/test-harness',
    message:
      'Production modules must not import or re-export @/core/runtime/test-harness (which pulls in node-sqlite-adapter).',
  },
];

const PROD_NO_TEST_HARNESS_PATTERNS = [
  {
    group: [
      '**/node-sqlite-adapter',
      '**/node-sqlite-adapter.*',
      '**/runtime/test-harness',
      '**/runtime/test-harness.*',
      '**/test-harness',
      '**/test-harness.*',
      './test-harness',
      './test-harness.*',
    ],
    message:
      'Production modules must never import node-sqlite-adapter or core/runtime/test-harness.',
  },
];

const PROD_NO_TEST_HARNESS_SYNTAX_REGEX =
  '(^|\\/)(node-sqlite-adapter|core\\/runtime\\/test-harness|runtime\\/test-harness|test-harness)(\\.[jt]sx?)?$';

const PROD_NO_TEST_HARNESS_SYNTAX = [
  {
    selector: `ImportExpression[source.value=/${PROD_NO_TEST_HARNESS_SYNTAX_REGEX}/]`,
    message:
      'Production modules must never dynamically import node-sqlite-adapter or test-harness.',
  },
  {
    selector: `CallExpression[callee.name="require"][arguments.0.value=/${PROD_NO_TEST_HARNESS_SYNTAX_REGEX}/]`,
    message: 'Production modules must never require() node-sqlite-adapter or test-harness.',
  },
  {
    selector: `TSImportType[source.value=/${PROD_NO_TEST_HARNESS_SYNTAX_REGEX}/]`,
    message:
      'Production modules must never reference node-sqlite-adapter or test-harness via inline import() types.',
  },
];

const RUNTIME_RESTRICTED_IMPORT_PATHS = [
  {
    name: 'react',
    message: 'mobile/src/core/runtime/** must stay framework-free (no React imports).',
  },
  {
    name: 'react-dom',
    message: 'mobile/src/core/runtime/** must stay framework-free (no react-dom imports).',
  },
  {
    name: 'react-native',
    message: 'mobile/src/core/runtime/** must stay framework-free (no React Native imports).',
  },
  {
    name: '@testing-library/react-native',
    message:
      'mobile/src/core/runtime/** must stay framework-free (no React Testing Library imports).',
  },
  {
    name: '@/core',
    message:
      'mobile/src/core/runtime/** must not import the @/core barrel; use direct relative paths for allowlisted pure siblings.',
  },
  {
    name: '..',
    message:
      'mobile/src/core/runtime/** must not import the parent core barrel (..); use direct relative paths for allowlisted pure siblings.',
  },
  {
    name: '../..',
    message: 'mobile/src/core/runtime/** must not import parent barrels (../..).',
  },
];

const RUNTIME_RESTRICTED_IMPORT_PATTERNS = [
  {
    group: ['react/*', 'react-dom/*', 'react-native/*', '@testing-library/react-native/*'],
    message:
      'mobile/src/core/runtime/** must stay framework-free (no React / react-dom / RN / RTL imports).',
  },
  {
    group: ['**/screens', '**/screens/**', '@/screens', '@/screens/**'],
    message:
      'mobile/src/core/runtime/** must not import from screens/; inject screen dependencies via ports.',
  },
  {
    group: ['**/components', '**/components/**', '@/components', '@/components/**'],
    message:
      'mobile/src/core/runtime/** must not import UI components; inject UI shell actions via UiShellPort.',
  },
  {
    group: ['@/core/*', '!@/core/runtime', '!@/core/runtime/*', '!@/core/runtime/**'],
    message:
      'mobile/src/core/runtime/** must not import @/core outside runtime internals; use direct relative paths for allowlisted pure siblings or inject via ports.',
  },
  {
    group: [
      '../../core',
      '../../core/**',
      '../../../core',
      '../../../core/**',
      '**/root-providers',
      '**/root-providers.*',
      '**/runtime-react',
      '**/runtime-react.*',
    ],
    message:
      'mobile/src/core/runtime/** must not import core outside runtime internals or depend on React contexts/RootProviders.',
  },
  {
    regex:
      '^\\.\\.\\/(?!(\\.\\.\\/|contracts$|http$|sha256$|authorized-image-cache$|crypto-polyfill$)).+$',
    message:
      'mobile/src/core/runtime/** may only import allowlisted pure core siblings (../contracts, ../http, ../sha256, ../authorized-image-cache, ../crypto-polyfill).',
  },
];

// Matches dynamic `import(...)` and `require(...)` strings targeting forbidden modules
// from inside `mobile/src/core/runtime/**`.
const RUNTIME_FORBIDDEN_DYNAMIC_REGEX = [
  '^(react|react-dom|react-native|@testing-library\\/react-native)(\\/|$)',
  '(^|\\/)(screens|components)(\\/|$)',
  '^@\\/core($|\\/(?!runtime(\\/|$)))',
  '^\\.\\.($|\\/(?!(\\.\\.\\/|contracts$|http$|sha256$|authorized-image-cache$|crypto-polyfill$)))',
  '^\\.\\.\\/\\.\\.($|\\/(core|root-providers|runtime-react)(\\/|$|\\.[jt]sx?$))',
  '(^|\\/)(root-providers|runtime-react)(\\.[jt]sx?)?$',
].join('|');

const RUNTIME_RESTRICTED_SYNTAX = [
  {
    selector: `ImportExpression[source.value=/${RUNTIME_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message:
      'mobile/src/core/runtime/** must not dynamically import React, React Native, screens/, components/, @/core outside runtime, or non-pure core siblings.',
  },
  {
    selector: `CallExpression[callee.name="require"][arguments.0.value=/${RUNTIME_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message:
      'mobile/src/core/runtime/** must not require() React, React Native, screens/, components/, @/core outside runtime, or non-pure core siblings.',
  },
];

const STORES_RESTRICTED_IMPORT_PATHS = [
  {
    name: 'react',
    message: 'mobile/src/stores/** must stay framework-free (no React imports).',
  },
  {
    name: 'react-dom',
    message: 'mobile/src/stores/** must stay framework-free (no react-dom imports).',
  },
  {
    name: 'react-native',
    message: 'mobile/src/stores/** must stay framework-free (no React Native imports).',
  },
  {
    name: '@testing-library/react-native',
    message: 'mobile/src/stores/** must stay framework-free (no React Testing Library imports).',
  },
  {
    name: '@tanstack/react-query',
    message: 'mobile/src/stores/** must stay TanStack-Query-free.',
  },
];

const STORES_RESTRICTED_IMPORT_PATTERNS = [
  {
    group: [
      'react/*',
      'react-dom/*',
      'react-native/*',
      '@testing-library/react-native/*',
      '@tanstack/react-query/*',
    ],
    message:
      'mobile/src/stores/** must stay framework-free (no React / react-dom / RN / RTL / TanStack Query imports).',
  },
  {
    group: ['**/screens', '**/screens/**', '@/screens', '@/screens/**'],
    message: 'mobile/src/stores/** must not import from screens/.',
  },
  {
    group: ['**/components', '**/components/**', '@/components', '@/components/**'],
    message: 'mobile/src/stores/** must not import from components/.',
  },
  {
    group: ['**/sync', '**/sync/**', '@/sync', '@/sync/**'],
    message: 'mobile/src/stores/** must not import from sync/.',
  },
];

// Matches dynamic `import(...)` and `require(...)` strings targeting forbidden modules
// from inside `mobile/src/stores/**`.
const STORES_FORBIDDEN_DYNAMIC_REGEX = [
  '^(react|react-dom|react-native|@testing-library\\/react-native|@tanstack\\/react-query)(\\/|$)',
  '(^|\\/)(screens|components|sync)(\\/|$)',
].join('|');

const STORES_RESTRICTED_SYNTAX = [
  {
    selector: 'JSXElement',
    message: 'mobile/src/stores/** must stay framework-free (no JSX).',
  },
  {
    selector: 'JSXFragment',
    message: 'mobile/src/stores/** must stay framework-free (no JSX).',
  },
  {
    selector: 'ImportExpression[source.type!="Literal"]',
    message:
      'mobile/src/stores/** must use string-literal module specifiers in dynamic import() (no template literals or computed paths).',
  },
  {
    selector: 'CallExpression[callee.name="require"][arguments.0.type!="Literal"]',
    message:
      'mobile/src/stores/** must use string-literal module specifiers in require() (no template literals or computed paths).',
  },
  {
    selector: `ImportExpression[source.value=/${STORES_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message:
      'mobile/src/stores/** must not dynamically import React, React Native, @tanstack/react-query, screens/, components/, or sync/.',
  },
  {
    selector: `CallExpression[callee.name="require"][arguments.0.value=/${STORES_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message:
      'mobile/src/stores/** must not require() React, React Native, @tanstack/react-query, screens/, components/, or sync/.',
  },
  {
    selector: `TSImportType[source.value=/${STORES_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message:
      'mobile/src/stores/** must not reference React, React Native, @tanstack/react-query, screens/, components/, or sync/ via inline import() types.',
  },
];

module.exports = defineConfig([
  expoConfig,
  {
    files: ['app/**/*.{js,jsx,ts,tsx}', 'src/**/*.{js,jsx,ts,tsx}'],
    plugins: {
      outpost: outpostPlugin,
    },
    rules: {
      'outpost/no-remove-clipped-subviews': 'error',
    },
  },
  {
    files: ['app/**/*.{js,jsx,ts,tsx}', 'src/**/*.{js,jsx,ts,tsx}'],
    ignores: ['**/*.test.{js,jsx,ts,tsx}', '**/*.spec.{js,jsx,ts,tsx}'],
    plugins: {
      outpost: outpostPlugin,
    },
    rules: {
      'outpost/no-raw-primitives': 'error',
    },
  },
  {
    files: ['app/**/*.{js,jsx,ts,tsx}', 'src/**/*.{js,jsx,ts,tsx}'],
    ignores: [
      '**/*.test.{js,jsx,ts,tsx}',
      '**/*.spec.{js,jsx,ts,tsx}',
      '**/*test-harness*.{js,jsx,ts,tsx}',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: PROD_NO_TEST_HARNESS_PATHS,
          patterns: PROD_NO_TEST_HARNESS_PATTERNS,
        },
      ],
      'no-restricted-syntax': ['error', ...PROD_NO_TEST_HARNESS_SYNTAX],
    },
  },
  {
    files: ['src/core/runtime/**/*.{js,jsx,ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: RUNTIME_RESTRICTED_IMPORT_PATHS,
          patterns: RUNTIME_RESTRICTED_IMPORT_PATTERNS,
        },
      ],
      'no-restricted-syntax': ['error', ...RUNTIME_RESTRICTED_SYNTAX],
    },
  },
  {
    files: ['src/core/runtime/**/*.{js,jsx,ts,tsx}'],
    ignores: ['**/*.test.{js,jsx,ts,tsx}', '**/*.spec.{js,jsx,ts,tsx}', '**/test-harness.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [...RUNTIME_RESTRICTED_IMPORT_PATHS, ...PROD_NO_TEST_HARNESS_PATHS],
          patterns: [...RUNTIME_RESTRICTED_IMPORT_PATTERNS, ...PROD_NO_TEST_HARNESS_PATTERNS],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...RUNTIME_RESTRICTED_SYNTAX,
        ...PROD_NO_TEST_HARNESS_SYNTAX,
      ],
    },
  },
  {
    files: ['src/stores/**/*.{js,jsx,ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: STORES_RESTRICTED_IMPORT_PATHS,
          patterns: STORES_RESTRICTED_IMPORT_PATTERNS,
        },
      ],
      'no-restricted-syntax': ['error', ...STORES_RESTRICTED_SYNTAX],
    },
  },
  {
    files: ['src/stores/**/*.{js,jsx,ts,tsx}'],
    ignores: [
      '**/*.test.{js,jsx,ts,tsx}',
      '**/*.spec.{js,jsx,ts,tsx}',
      '**/*test-harness*.{js,jsx,ts,tsx}',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [...STORES_RESTRICTED_IMPORT_PATHS, ...PROD_NO_TEST_HARNESS_PATHS],
          patterns: [...STORES_RESTRICTED_IMPORT_PATTERNS, ...PROD_NO_TEST_HARNESS_PATTERNS],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...STORES_RESTRICTED_SYNTAX,
        ...PROD_NO_TEST_HARNESS_SYNTAX,
      ],
    },
  },
  {
    files: ['eslint-rules/**/*.js', 'fingerprint.config.js', 'plugins/**/*.js', 'scripts/**/*.js'],
    languageOptions: {
      globals: {
        __dirname: 'readonly',
        __filename: 'readonly',
        console: 'readonly',
        module: 'readonly',
        process: 'readonly',
        require: 'readonly',
      },
    },
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
      },
    },
  },
  {
    ignores: ['.expo/**', 'android/**', 'compat/**', 'dist/**', 'ios/**', 'node_modules/**'],
  },
]);
