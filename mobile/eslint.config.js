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

const RUNTIME_RESTRICTED_IMPORT_PATHS = [
  {
    name: 'react',
    message: 'mobile/src/core/runtime/** must stay framework-free (no React imports).',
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
      'mobile/src/core/runtime/** must not import the @/core barrel; use direct relative paths for pure siblings.',
  },
  {
    name: '..',
    message:
      'mobile/src/core/runtime/** must not import the parent core barrel (..); use direct relative paths for pure siblings.',
  },
  {
    name: '../index',
    message: 'mobile/src/core/runtime/** must not import the parent core barrel (../index).',
  },
  {
    name: '../mobile-runtime-context',
    message: 'mobile/src/core/runtime/** must not depend on React runtime contexts.',
  },
  {
    name: '../root-providers',
    message: 'mobile/src/core/runtime/** must not depend on RootProviders.',
  },
];

const RUNTIME_RESTRICTED_IMPORT_PATTERNS = [
  {
    group: ['react/*', 'react-native/*', '@testing-library/react-native/*'],
    message: 'mobile/src/core/runtime/** must stay framework-free (no React / RN / RTL imports).',
  },
  {
    group: [
      '**/screens',
      '**/screens/**',
      '@/screens',
      '@/screens/**',
      '../screens',
      '../screens/**',
      '../../screens',
      '../../screens/**',
    ],
    message:
      'mobile/src/core/runtime/** must not import from screens/; inject screen dependencies via ports.',
  },
  {
    group: ['@/core/*', '!@/core/runtime', '!@/core/runtime/*', '!@/core/runtime/**'],
    message:
      'mobile/src/core/runtime/** must not import @/core outside runtime internals; use direct relative paths for pure siblings or inject via ports.',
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
    files: ['src/core/runtime/**/*.{js,jsx,ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: RUNTIME_RESTRICTED_IMPORT_PATHS,
          patterns: RUNTIME_RESTRICTED_IMPORT_PATTERNS,
        },
      ],
    },
  },
  {
    files: ['src/core/runtime/**/*.{js,jsx,ts,tsx}'],
    ignores: ['**/*.test.{js,jsx,ts,tsx}', '**/*.spec.{js,jsx,ts,tsx}', '**/test-harness.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            ...RUNTIME_RESTRICTED_IMPORT_PATHS,
            {
              name: './test-harness',
              message:
                'Production runtime modules must not import or re-export test-harness (which pulls in node-sqlite-adapter).',
            },
          ],
          patterns: [
            ...RUNTIME_RESTRICTED_IMPORT_PATTERNS,
            {
              group: ['**/node-sqlite-adapter', '**/test-harness'],
              message:
                'Production runtime modules must never import node-sqlite-adapter or test-harness.',
            },
          ],
        },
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
