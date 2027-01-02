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

const createFrameworkFreeImportPaths = (scope) => [
  {
    name: 'react',
    message: `${scope} must stay framework-free (no React imports).`,
  },
  {
    name: 'react-dom',
    message: `${scope} must stay framework-free (no react-dom imports).`,
  },
  {
    name: 'react-native',
    message: `${scope} must stay framework-free (no React Native imports).`,
  },
  {
    name: '@testing-library/react-native',
    message: `${scope} must stay framework-free (no React Testing Library imports).`,
  },
  {
    name: '@tanstack/react-query',
    message: `${scope} must stay TanStack-Query-free.`,
  },
];

const createFrameworkFreeImportPatterns = (scope) => [
  {
    group: [
      'react/*',
      'react-dom/*',
      'react-native/*',
      'react-native-*',
      'react-native-*/*',
      '@react-native/*',
      '@testing-library/react-native/*',
      '@tanstack/*',
    ],
    message: `${scope} must stay framework-free (no React / react-dom / RN / RTL / TanStack imports).`,
  },
  {
    group: ['**/screens', '**/screens/**', '@/screens', '@/screens/**'],
    message: `${scope} must not import from screens/.`,
  },
  {
    group: ['**/components', '**/components/**', '@/components', '@/components/**'],
    message: `${scope} must not import from components/.`,
  },
  {
    group: ['**/sync', '**/sync/**', '@/sync', '@/sync/**'],
    message: `${scope} must not import from sync/.`,
  },
];

// Matches dynamic `import(...)` and `require(...)` strings targeting forbidden modules
// from inside framework-free `mobile/src/stores/**`, `mobile/src/contacts/**`, and
// pure `mobile/src/notes/**` / `mobile/src/mail/**` domain modules.
const STORES_FORBIDDEN_DYNAMIC_REGEX = [
  '^(react|react-dom|react-native|@react-native|@testing-library\\/react-native|@tanstack)(\\/|$)',
  '^react-native-',
  '(^|\\/)(screens|components|sync)(\\/|$)',
].join('|');

const SCRATCHPAD_SESSION_FORBIDDEN_DYNAMIC_REGEX = '(^|\\/)scratchpad-session(\\.[jt]sx?)?$';

const MAIL_UI_FORBIDDEN_DYNAMIC_REGEX = [
  '(^|\\/)MailHtmlReader(\\.[jt]sx?)?$',
  '(^|\\/)composer-engine(\\/|$|\\.[jt]sx?$)',
].join('|');

const STORES_MIXED_MAIL_BARREL_REGEX = '^((\\.\\.\\/){2,}|@\\/)mail(\\/(index(\\.[jt]sx?)?)?)?$';
const STORES_TOP_LEVEL_MIXED_MAIL_BARREL_REGEX =
  '^((\\.\\.\\/)+|@\\/)mail(\\/(index(\\.[jt]sx?)?)?)?$';

const createNoMailUiImportPatterns = (scope) => [
  {
    group: [
      './MailHtmlReader',
      './MailHtmlReader.*',
      '**/MailHtmlReader',
      '**/MailHtmlReader.*',
      '@/mail/MailHtmlReader',
      '@/mail/MailHtmlReader.*',
    ],
    message: `${scope} must not import MailHtmlReader (which depends on React Native WebView UI).`,
  },
  {
    group: [
      './composer-engine',
      './composer-engine/**',
      '**/composer-engine',
      '**/composer-engine/**',
      '@/mail/composer-engine',
      '@/mail/composer-engine/**',
    ],
    message: `${scope} must not import composer-engine (which depends on React Native composer UI).`,
  },
];

const createNoMailUiSyntax = (scope) => [
  {
    selector: `ImportExpression[source.value=/${MAIL_UI_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message: `${scope} must not dynamically import MailHtmlReader or composer-engine.`,
  },
  {
    selector: `CallExpression[callee.name="require"][arguments.0.value=/${MAIL_UI_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message: `${scope} must not require() MailHtmlReader or composer-engine.`,
  },
  {
    selector: `TSImportType[source.value=/${MAIL_UI_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message: `${scope} must not reference MailHtmlReader or composer-engine via inline import() types.`,
  },
];

const createNoMixedMailBarrelImportPatterns = (scope, regex) => [
  {
    regex,
    message: `${scope} must not import the mixed src/mail root barrel; import pure submodules or mail/domain instead.`,
  },
];

const createNoMixedMailBarrelSyntax = (scope, regex) => [
  {
    selector: `ImportExpression[source.value=/${regex}/]`,
    message: `${scope} must not dynamically import the mixed src/mail root barrel.`,
  },
  {
    selector: `CallExpression[callee.name="require"][arguments.0.value=/${regex}/]`,
    message: `${scope} must not require() the mixed src/mail root barrel.`,
  },
  {
    selector: `TSImportType[source.value=/${regex}/]`,
    message: `${scope} must not reference the mixed src/mail root barrel via inline import() types.`,
  },
];

const createNoScratchpadSessionImportPatterns = (scope) => [
  {
    group: [
      './scratchpad-session',
      './scratchpad-session.*',
      '**/scratchpad-session',
      '**/scratchpad-session.*',
      '@/notes/scratchpad-session',
      '@/notes/scratchpad-session.*',
    ],
    message: `${scope} must not import scratchpad-session (which depends on React, queue, and sync).`,
  },
];

const createNoScratchpadSessionSyntax = (scope) => [
  {
    selector: `ImportExpression[source.value=/${SCRATCHPAD_SESSION_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message: `${scope} must not dynamically import scratchpad-session.`,
  },
  {
    selector: `CallExpression[callee.name="require"][arguments.0.value=/${SCRATCHPAD_SESSION_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message: `${scope} must not require() scratchpad-session.`,
  },
  {
    selector: `TSImportType[source.value=/${SCRATCHPAD_SESSION_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message: `${scope} must not reference scratchpad-session via inline import() types.`,
  },
];

const createFrameworkFreeSyntax = (scope) => [
  {
    selector: 'JSXElement',
    message: `${scope} must stay framework-free (no JSX).`,
  },
  {
    selector: 'JSXFragment',
    message: `${scope} must stay framework-free (no JSX).`,
  },
  {
    selector: 'ImportExpression[source.type!="Literal"]',
    message: `${scope} must use string-literal module specifiers in dynamic import() (no template literals or computed paths).`,
  },
  {
    selector: 'CallExpression[callee.name="require"][arguments.0.type!="Literal"]',
    message: `${scope} must use string-literal module specifiers in require() (no template literals or computed paths).`,
  },
  {
    selector: `ImportExpression[source.value=/${STORES_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message: `${scope} must not dynamically import React, React Native, @tanstack/react-query, screens/, components/, or sync/.`,
  },
  {
    selector: `CallExpression[callee.name="require"][arguments.0.value=/${STORES_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message: `${scope} must not require() React, React Native, @tanstack/react-query, screens/, components/, or sync/.`,
  },
  {
    selector: `TSImportType[source.value=/${STORES_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message: `${scope} must not reference React, React Native, @tanstack/react-query, screens/, components/, or sync/ via inline import() types.`,
  },
];

const STORES_RESTRICTED_IMPORT_PATHS = createFrameworkFreeImportPaths('mobile/src/stores/**');
const STORES_RESTRICTED_IMPORT_PATTERNS = [
  ...createFrameworkFreeImportPatterns('mobile/src/stores/**'),
  ...createNoScratchpadSessionImportPatterns('mobile/src/stores/**'),
  ...createNoMailUiImportPatterns('mobile/src/stores/**'),
  ...createNoMixedMailBarrelImportPatterns('mobile/src/stores/**', STORES_MIXED_MAIL_BARREL_REGEX),
];
const STORES_RESTRICTED_SYNTAX = [
  ...createFrameworkFreeSyntax('mobile/src/stores/**'),
  ...createNoScratchpadSessionSyntax('mobile/src/stores/**'),
  ...createNoMailUiSyntax('mobile/src/stores/**'),
  ...createNoMixedMailBarrelSyntax('mobile/src/stores/**', STORES_MIXED_MAIL_BARREL_REGEX),
];
const STORES_TOP_LEVEL_RESTRICTED_IMPORT_PATTERNS = [
  ...createFrameworkFreeImportPatterns('mobile/src/stores/**'),
  ...createNoScratchpadSessionImportPatterns('mobile/src/stores/**'),
  ...createNoMailUiImportPatterns('mobile/src/stores/**'),
  ...createNoMixedMailBarrelImportPatterns(
    'mobile/src/stores/**',
    STORES_TOP_LEVEL_MIXED_MAIL_BARREL_REGEX,
  ),
];
const STORES_TOP_LEVEL_RESTRICTED_SYNTAX = [
  ...createFrameworkFreeSyntax('mobile/src/stores/**'),
  ...createNoScratchpadSessionSyntax('mobile/src/stores/**'),
  ...createNoMailUiSyntax('mobile/src/stores/**'),
  ...createNoMixedMailBarrelSyntax(
    'mobile/src/stores/**',
    STORES_TOP_LEVEL_MIXED_MAIL_BARREL_REGEX,
  ),
];

const CONTACTS_DOMAIN_RESTRICTED_IMPORT_PATHS =
  createFrameworkFreeImportPaths('mobile/src/contacts/**');
const CONTACTS_DOMAIN_RESTRICTED_IMPORT_PATTERNS =
  createFrameworkFreeImportPatterns('mobile/src/contacts/**');
const CONTACTS_DOMAIN_RESTRICTED_SYNTAX = createFrameworkFreeSyntax('mobile/src/contacts/**');

const NOTES_DOMAIN_SCOPE = 'pure mobile/src/notes/** domain modules';
const NOTES_DOMAIN_EXTRA_FORBIDDEN_DYNAMIC_REGEX = [
  '^expo($|-|\\/)',
  '(^|\\/)(core|queue|storage|stores)(\\/|$)',
].join('|');
const NOTES_DOMAIN_RESTRICTED_IMPORT_PATHS = [
  ...createFrameworkFreeImportPaths(NOTES_DOMAIN_SCOPE),
  {
    name: 'expo',
    message: `${NOTES_DOMAIN_SCOPE} must stay Expo-free.`,
  },
];
const NOTES_DOMAIN_RESTRICTED_IMPORT_PATTERNS = [
  ...createFrameworkFreeImportPatterns(NOTES_DOMAIN_SCOPE),
  ...createNoScratchpadSessionImportPatterns(NOTES_DOMAIN_SCOPE),
  {
    group: ['expo/*', 'expo-*', 'expo-*/*'],
    message: `${NOTES_DOMAIN_SCOPE} must stay Expo-free.`,
  },
  {
    group: ['**/core', '**/core/**', '@/core', '@/core/**'],
    message: `${NOTES_DOMAIN_SCOPE} must not import from core/ (which re-exports React contexts).`,
  },
  {
    group: ['**/queue', '**/queue/**', '@/queue', '@/queue/**'],
    message: `${NOTES_DOMAIN_SCOPE} must not import from queue/ (which depends on notes/).`,
  },
  {
    group: ['**/storage', '**/storage/**', '@/storage', '@/storage/**'],
    message: `${NOTES_DOMAIN_SCOPE} must not import from storage/ (which depends on notes/).`,
  },
  {
    group: ['**/stores', '**/stores/**', '@/stores', '@/stores/**'],
    message: `${NOTES_DOMAIN_SCOPE} must not import from stores/ (which depends on notes/).`,
  },
];
const NOTES_DOMAIN_RESTRICTED_SYNTAX = [
  ...createFrameworkFreeSyntax(NOTES_DOMAIN_SCOPE),
  ...createNoScratchpadSessionSyntax(NOTES_DOMAIN_SCOPE),
  {
    selector: `ImportExpression[source.value=/${NOTES_DOMAIN_EXTRA_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message: `${NOTES_DOMAIN_SCOPE} must not dynamically import expo*, core/, queue/, storage/, or stores/.`,
  },
  {
    selector: `CallExpression[callee.name="require"][arguments.0.value=/${NOTES_DOMAIN_EXTRA_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message: `${NOTES_DOMAIN_SCOPE} must not require() expo*, core/, queue/, storage/, or stores/.`,
  },
  {
    selector: `TSImportType[source.value=/${NOTES_DOMAIN_EXTRA_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message: `${NOTES_DOMAIN_SCOPE} must not reference expo*, core/, queue/, storage/, or stores/ via inline import() types.`,
  },
];

const MAIL_DOMAIN_SCOPE = 'pure mobile/src/mail/** domain modules';
// Matches `.`, `./`, `./index`, `./index.ts`, etc. (the mixed `src/mail` root barrel).
const MAIL_DOMAIN_LOCAL_BARREL_REGEX = '^\\.(\\/(index(\\.[jt]sx?)?)?)?$';
// Pure Mail domain modules may only leave `src/mail/` for `../core/http` (never
// `surfaces/`, `navigation/`, `auth/`, `screens/`, `components/`, `sync/`, `storage/`,
// `stores/`, `queue/`, other `core/*`, or `../mail` mixed barrel).
const MAIL_DOMAIN_FORBIDDEN_PARENT_REGEX = '^\\.\\.(\\/(?!core\\/http(\\.[jt]sx?)?$).*)?$';
// TEMPORARY (#1779, removed in #1798): allow ONLY `../storage/bulk-cache` and `../storage/cache-db`
// (in addition to `../core/http`) inside `src/mail/html-pipeline.ts` until
// `createMailHtmlOfflineCache` is removed.
const MAIL_HTML_PIPELINE_FORBIDDEN_PARENT_REGEX =
  '^\\.\\.(\\/(?!(core\\/http|storage\\/(bulk-cache|cache-db))(\\.[jt]sx?)?$).*)?$';
// Allow `@/core/http` and pure `@/mail/<submodule>` (excluding `@/mail`, `@/mail/`,
// `@/mail/index`, `@/mail/MailHtmlReader`, and `@/mail/composer-engine`).
const MAIL_DOMAIN_FORBIDDEN_ALIAS_REGEX =
  '^@\\/(?!core\\/http(\\.[jt]sx?)?$|mail\\/(?!($|index(\\.[jt]sx?)?$|MailHtmlReader(\\.[jt]sx?)?$|composer-engine(\\/|$|\\.[jt]sx?$))).+$)';
const MAIL_DOMAIN_FORBIDDEN_EXPO_DYNAMIC_REGEX = '^(expo($|-|\\/)|@expo\\/)';

const MAIL_DOMAIN_EXTRA_FORBIDDEN_DYNAMIC_REGEX = [
  MAIL_DOMAIN_FORBIDDEN_EXPO_DYNAMIC_REGEX,
  MAIL_DOMAIN_LOCAL_BARREL_REGEX,
  MAIL_DOMAIN_FORBIDDEN_PARENT_REGEX,
  MAIL_DOMAIN_FORBIDDEN_ALIAS_REGEX,
].join('|');
const MAIL_HTML_PIPELINE_EXTRA_FORBIDDEN_DYNAMIC_REGEX = [
  MAIL_DOMAIN_FORBIDDEN_EXPO_DYNAMIC_REGEX,
  MAIL_DOMAIN_LOCAL_BARREL_REGEX,
  MAIL_HTML_PIPELINE_FORBIDDEN_PARENT_REGEX,
  MAIL_DOMAIN_FORBIDDEN_ALIAS_REGEX,
].join('|');

const MAIL_DOMAIN_RESTRICTED_IMPORT_PATHS = [
  ...createFrameworkFreeImportPaths(MAIL_DOMAIN_SCOPE),
  {
    name: 'expo',
    message: `${MAIL_DOMAIN_SCOPE} must stay Expo-free.`,
  },
];
const MAIL_DOMAIN_SHARED_IMPORT_PATTERNS = [
  ...createFrameworkFreeImportPatterns(MAIL_DOMAIN_SCOPE),
  ...createNoMailUiImportPatterns(MAIL_DOMAIN_SCOPE),
  {
    group: ['expo/*', 'expo-*', 'expo-*/*', '@expo/*'],
    message: `${MAIL_DOMAIN_SCOPE} must stay Expo-free.`,
  },
  {
    regex: MAIL_DOMAIN_LOCAL_BARREL_REGEX,
    message: `${MAIL_DOMAIN_SCOPE} must not import the mixed src/mail root barrel.`,
  },
  {
    regex: MAIL_DOMAIN_FORBIDDEN_ALIAS_REGEX,
    message: `${MAIL_DOMAIN_SCOPE} may only import @/core/http or pure @/mail/* submodules via @/ aliases.`,
  },
];
const MAIL_DOMAIN_RESTRICTED_IMPORT_PATTERNS = [
  ...MAIL_DOMAIN_SHARED_IMPORT_PATTERNS,
  {
    regex: MAIL_DOMAIN_FORBIDDEN_PARENT_REGEX,
    message: `${MAIL_DOMAIN_SCOPE} may only import ../core/http outside src/mail/ (no screens/, surfaces/, navigation/, auth/, storage/, stores/, sync/, queue/, or other core/ modules).`,
  },
];
const MAIL_HTML_PIPELINE_RESTRICTED_IMPORT_PATTERNS = [
  ...MAIL_DOMAIN_SHARED_IMPORT_PATTERNS,
  {
    regex: MAIL_HTML_PIPELINE_FORBIDDEN_PARENT_REGEX,
    message:
      'mobile/src/mail/html-pipeline.ts may only import ../core/http (plus temporary ../storage/bulk-cache and ../storage/cache-db until #1798 removes createMailHtmlOfflineCache).',
  },
];
const MAIL_DOMAIN_SHARED_SYNTAX = [
  ...createFrameworkFreeSyntax(MAIL_DOMAIN_SCOPE),
  ...createNoMailUiSyntax(MAIL_DOMAIN_SCOPE),
];
const MAIL_DOMAIN_RESTRICTED_SYNTAX = [
  ...MAIL_DOMAIN_SHARED_SYNTAX,
  {
    selector: `ImportExpression[source.value=/${MAIL_DOMAIN_EXTRA_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message: `${MAIL_DOMAIN_SCOPE} must not dynamically import expo/@expo*, the mixed src/mail barrel, or modules outside src/mail/ other than core/http.`,
  },
  {
    selector: `CallExpression[callee.name="require"][arguments.0.value=/${MAIL_DOMAIN_EXTRA_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message: `${MAIL_DOMAIN_SCOPE} must not require() expo/@expo*, the mixed src/mail barrel, or modules outside src/mail/ other than core/http.`,
  },
  {
    selector: `TSImportType[source.value=/${MAIL_DOMAIN_EXTRA_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message: `${MAIL_DOMAIN_SCOPE} must not reference expo/@expo*, the mixed src/mail barrel, or modules outside src/mail/ other than core/http via inline import() types.`,
  },
];
const MAIL_HTML_PIPELINE_RESTRICTED_SYNTAX = [
  ...MAIL_DOMAIN_SHARED_SYNTAX,
  {
    selector: `ImportExpression[source.value=/${MAIL_HTML_PIPELINE_EXTRA_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message:
      'mobile/src/mail/html-pipeline.ts must not dynamically import expo/@expo*, the mixed src/mail barrel, or modules outside src/mail/ other than core/http (and temporary bulk-cache/cache-db).',
  },
  {
    selector: `CallExpression[callee.name="require"][arguments.0.value=/${MAIL_HTML_PIPELINE_EXTRA_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message:
      'mobile/src/mail/html-pipeline.ts must not require() expo/@expo*, the mixed src/mail barrel, or modules outside src/mail/ other than core/http (and temporary bulk-cache/cache-db).',
  },
  {
    selector: `TSImportType[source.value=/${MAIL_HTML_PIPELINE_EXTRA_FORBIDDEN_DYNAMIC_REGEX}/]`,
    message:
      'mobile/src/mail/html-pipeline.ts must not reference expo/@expo*, the mixed src/mail barrel, or modules outside src/mail/ other than core/http (and temporary bulk-cache/cache-db) via inline import() types.',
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
    files: ['src/stores/*.{js,jsx,ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: STORES_RESTRICTED_IMPORT_PATHS,
          patterns: STORES_TOP_LEVEL_RESTRICTED_IMPORT_PATTERNS,
        },
      ],
      'no-restricted-syntax': ['error', ...STORES_TOP_LEVEL_RESTRICTED_SYNTAX],
    },
  },
  {
    files: ['src/stores/*.{js,jsx,ts,tsx}'],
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
          patterns: [
            ...STORES_TOP_LEVEL_RESTRICTED_IMPORT_PATTERNS,
            ...PROD_NO_TEST_HARNESS_PATTERNS,
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...STORES_TOP_LEVEL_RESTRICTED_SYNTAX,
        ...PROD_NO_TEST_HARNESS_SYNTAX,
      ],
    },
  },
  {
    files: ['src/contacts/**/*.{js,jsx,ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: CONTACTS_DOMAIN_RESTRICTED_IMPORT_PATHS,
          patterns: CONTACTS_DOMAIN_RESTRICTED_IMPORT_PATTERNS,
        },
      ],
      'no-restricted-syntax': ['error', ...CONTACTS_DOMAIN_RESTRICTED_SYNTAX],
    },
  },
  {
    files: ['src/contacts/**/*.{js,jsx,ts,tsx}'],
    ignores: [
      '**/*.test.{js,jsx,ts,tsx}',
      '**/*.spec.{js,jsx,ts,tsx}',
      '**/*test-harness*.{js,jsx,ts,tsx}',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [...CONTACTS_DOMAIN_RESTRICTED_IMPORT_PATHS, ...PROD_NO_TEST_HARNESS_PATHS],
          patterns: [
            ...CONTACTS_DOMAIN_RESTRICTED_IMPORT_PATTERNS,
            ...PROD_NO_TEST_HARNESS_PATTERNS,
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...CONTACTS_DOMAIN_RESTRICTED_SYNTAX,
        ...PROD_NO_TEST_HARNESS_SYNTAX,
      ],
    },
  },
  {
    files: ['src/notes/**/*.{js,jsx,ts,tsx}'],
    ignores: [
      '**/scratchpad-session.{js,jsx,ts,tsx}',
      '**/*.test.{js,jsx,ts,tsx}',
      '**/*.spec.{js,jsx,ts,tsx}',
      '**/*test-harness*.{js,jsx,ts,tsx}',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [...NOTES_DOMAIN_RESTRICTED_IMPORT_PATHS, ...PROD_NO_TEST_HARNESS_PATHS],
          patterns: [...NOTES_DOMAIN_RESTRICTED_IMPORT_PATTERNS, ...PROD_NO_TEST_HARNESS_PATTERNS],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...NOTES_DOMAIN_RESTRICTED_SYNTAX,
        ...PROD_NO_TEST_HARNESS_SYNTAX,
      ],
    },
  },
  {
    files: ['src/mail/**/*.{js,jsx,ts,tsx}'],
    ignores: [
      '**/MailHtmlReader.{js,jsx,ts,tsx}',
      'src/mail/composer-engine/**',
      // Mixed root barrel re-exporting UI modules (`MailHtmlReader`, `composer-engine`).
      'src/mail/index.{js,jsx,ts,tsx}',
      // TEMPORARY (#1779, removed in #1798): covered by dedicated block below with storage exemption.
      'src/mail/html-pipeline.{js,jsx,ts,tsx}',
      '**/*.test.{js,jsx,ts,tsx}',
      '**/*.spec.{js,jsx,ts,tsx}',
      '**/*test-harness*.{js,jsx,ts,tsx}',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [...MAIL_DOMAIN_RESTRICTED_IMPORT_PATHS, ...PROD_NO_TEST_HARNESS_PATHS],
          patterns: [...MAIL_DOMAIN_RESTRICTED_IMPORT_PATTERNS, ...PROD_NO_TEST_HARNESS_PATTERNS],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...MAIL_DOMAIN_RESTRICTED_SYNTAX,
        ...PROD_NO_TEST_HARNESS_SYNTAX,
      ],
    },
  },
  // TEMPORARY (#1779, removed in #1798): `html-pipeline.ts` retains `createMailHtmlOfflineCache`
  // until callers migrate to `stores.mail`, so only `storage/bulk-cache` and `storage/cache-db`
  // are temporarily exempted from the pure Mail domain `storage/` ban.
  {
    files: ['src/mail/html-pipeline.{js,jsx,ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [...MAIL_DOMAIN_RESTRICTED_IMPORT_PATHS, ...PROD_NO_TEST_HARNESS_PATHS],
          patterns: [
            ...MAIL_HTML_PIPELINE_RESTRICTED_IMPORT_PATTERNS,
            ...PROD_NO_TEST_HARNESS_PATTERNS,
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...MAIL_HTML_PIPELINE_RESTRICTED_SYNTAX,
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
