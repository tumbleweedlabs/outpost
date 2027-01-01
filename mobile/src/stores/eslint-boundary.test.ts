/** @jest-environment node */
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const MOBILE_ROOT = path.resolve(__dirname, '../..');

interface LintCase {
  readonly file: string;
  readonly code: string;
}

interface LintCaseResult {
  readonly file: string;
  readonly ruleIds: readonly string[];
}

/**
 * Runs the real `mobile/eslint.config.js` via `ESLint.lintText` in a clean Node
 * subprocess because `@outpost/mobile-eslint-compat/flat` registers Node module
 * hooks (`module.registerHooks`), which Jest's sandboxed VM runtime forbids.
 */
function lintCasesWithMobileEslint(cases: readonly LintCase[]): LintCaseResult[] {
  const runnerScript = `
    const { ESLint } = require('eslint');
    (async () => {
      const input = JSON.parse(process.env.ESLINT_CASES_JSON || '[]');
      const eslint = new ESLint({ cwd: process.cwd() });
      const results = [];
      for (const item of input) {
        const [res] = await eslint.lintText(item.code, { filePath: item.file });
        results.push({
          file: item.file,
          ruleIds: (res?.messages ?? []).map((m) => m.ruleId).filter(Boolean),
        });
      }
      process.stdout.write(JSON.stringify(results));
    })().catch((error) => {
      console.error(error);
      process.exit(1);
    });
  `;
  const stdout = execFileSync(process.execPath, ['-e', runnerScript], {
    cwd: MOBILE_ROOT,
    env: { ...process.env, ESLINT_CASES_JSON: JSON.stringify(cases) },
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  return JSON.parse(stdout) as LintCaseResult[];
}

describe('mobile/src/stores/** ESLint import & syntax boundary (#1686)', () => {
  it('enforces banned imports, dynamic import/require, template literals, TSImportType, and JSX while allowing pure store dependencies', () => {
    const bannedCases: readonly {
      readonly file: string;
      readonly code: string;
      readonly expectedRule: 'no-restricted-imports' | 'no-restricted-syntax';
    }[] = [
      // Static imports, import type, and re-exports
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "import React from 'react';\nexport const x = React;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "import { View } from 'react-native';\nexport const x = View;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "import type { QueryClient } from '@tanstack/react-query';\nexport type Q = QueryClient;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "import { foo } from '../../screens/tasks/types';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "import { foo } from '@/screens/tasks';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/drive/drive-store.ts',
        code: "import { driveQueryKeys } from '../../screens/drive/drive-queries';\nexport const k = driveQueryKeys;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/drive/drive-store.ts',
        code: "import { sortDriveItems } from '@/screens/drive';\nexport const s = sortDriveItems;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "import { foo } from '@/components/Button';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "import { foo } from '../../sync/invalidation';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/foo.ts',
        code: "export { x } from '../sync';\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "import { foo } from '../../storage/node-sqlite-adapter';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "import { foo } from '../test-harness';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "import { foo } from '@/stores/test-harness';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "import { foo } from '@/core/runtime/test-harness';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      // Dynamic import() & require() (string literal & template literal)
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "export const load = () => import('react-native');\n",
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "export const load = () => import('@tanstack/react-query');\n",
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "export const load = () => import('../../sync/invalidation');\n",
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "export const load = () => import('../../storage/node-sqlite-adapter');\n",
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "export const load = () => require('@/core/runtime/test-harness');\n",
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: 'export const load = () => import(`react`);\n',
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: 'export const load = () => require(`react`);\n',
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: 'export const load = () => import(`../../storage/node-sqlite-adapter`);\n',
        expectedRule: 'no-restricted-syntax',
      },
      // Inline TSImportType
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "export type NodeRef = import('react').ReactNode;\n",
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "export type ScreenTask = import('../../screens/tasks/types').TaskResource;\n",
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: "export type NodeAdapter = import('../../storage/node-sqlite-adapter').NodeSqliteDriver;\n",
        expectedRule: 'no-restricted-syntax',
      },
      // JSX
      {
        file: 'src/stores/tasks/tasks-store.tsx',
        code: 'export const El = () => <div />;\n',
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/stores/tasks/tasks-store.tsx',
        code: 'export const Frag = () => <></>;\n',
        expectedRule: 'no-restricted-syntax',
      },
      // Store test files must still reject React / TanStack Query
      {
        file: 'src/stores/tasks/tasks-store.test.ts',
        code: "import { QueryClient } from '@tanstack/react-query';\nexport const q = QueryClient;\n",
        expectedRule: 'no-restricted-imports',
      },
      // Calendar store boundary coverage (#1717)
      {
        file: 'src/stores/calendar/calendar-store.ts',
        code: "import React from 'react';\nexport const x = React;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/calendar/calendar-store.ts',
        code: "import { View } from 'react-native';\nexport const x = View;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/calendar/calendar-store.ts',
        code: "import type { QueryClient } from '@tanstack/react-query';\nexport type Q = QueryClient;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/calendar/calendar-store.ts',
        code: "import { foo } from '../../screens/calendar/calendar-queries';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/calendar/calendar-store.ts',
        code: "import { foo } from '@/screens/calendar';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/calendar/calendar-store.ts',
        code: "import { foo } from '@/components/Button';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/calendar/calendar-store.ts',
        code: "import { foo } from '../../sync/calendar-background-prefetch';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/calendar/calendar-store.ts',
        code: "import { foo } from '../../storage/node-sqlite-adapter';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/calendar/calendar-store.ts',
        code: "import { foo } from '@/core/runtime/test-harness';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/stores/calendar/calendar-store.ts',
        code: "export const load = () => import('react-native');\n",
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/stores/calendar/calendar-store.ts',
        code: "export const load = () => import('../../sync/calendar-background-prefetch');\n",
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/stores/calendar/calendar-store.ts',
        code: "export const load = () => require('@/core/runtime/test-harness');\n",
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/stores/calendar/calendar-store.ts',
        code: "export type ScreenCal = import('../../screens/calendar/calendar-queries').CalendarQueryKey;\n",
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/stores/calendar/calendar-store.tsx',
        code: 'export const El = () => <div />;\n',
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/stores/calendar/calendar-store.test.ts',
        code: "import { QueryClient } from '@tanstack/react-query';\nexport const q = QueryClient;\n",
        expectedRule: 'no-restricted-imports',
      },
      // Neutral Contacts domain module (`mobile/src/contacts/**`, #1725)
      {
        file: 'src/contacts/types.ts',
        code: "import React from 'react';\nexport const x = React;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/contacts/types.ts',
        code: "import { View } from 'react-native';\nexport const x = View;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/contacts/query-keys.ts',
        code: "import type { QueryClient } from '@tanstack/react-query';\nexport type Q = QueryClient;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/contacts/types.ts',
        code: "import { foo } from '../screens/contacts/contacts-queries';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/contacts/types.ts',
        code: "import { foo } from '@/screens/contacts';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/contacts/types.ts',
        code: "import { foo } from '@/components/Button';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/contacts/types.ts',
        code: "import { foo } from '../sync/contacts-background-prefetch';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/contacts/types.ts',
        code: "import { foo } from '../storage/node-sqlite-adapter';\nexport const x = foo;\n",
        expectedRule: 'no-restricted-imports',
      },
      {
        file: 'src/contacts/types.ts',
        code: "export const load = () => import('react-native');\n",
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/contacts/types.ts',
        code: "export const load = () => require('@/screens/contacts');\n",
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/contacts/types.ts',
        code: "export type ScreenContact = import('../screens/contacts/contacts-queries').ContactDraftRow;\n",
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/contacts/types.tsx',
        code: 'export const El = () => <div />;\n',
        expectedRule: 'no-restricted-syntax',
      },
      {
        file: 'src/contacts/query-keys.test.ts',
        code: "import { QueryClient } from '@tanstack/react-query';\nexport const q = QueryClient;\n",
        expectedRule: 'no-restricted-imports',
      },
    ];

    const allowedCases: readonly LintCase[] = [
      {
        file: 'src/stores/tasks/tasks-store.ts',
        code: [
          "import { isDiskFullError } from '../../storage/disk-full';",
          "import { todayDateKeyInTimeZone } from '../../tasks/types';",
          "export const loadSibling = () => import('./sync-reconciler');",
          'export const refs = [isDiskFullError, todayDateKeyInTimeZone];',
          '',
        ].join('\n'),
      },
      {
        file: 'src/stores/drive/drive-store.ts',
        code: [
          "import { DRIVE_PREFERENCES_QUERY_KEY, DriveRequestError, driveQueryKeys, sortDriveItems, type DriveItem } from '../../drive';",
          "import { driveItemExtension, driveSearchSortFor, searchHitToDriveItem } from '../../drive/types';",
          "import { driveQueryKeys as keys } from '../../drive/query-keys';",
          "import { DRIVE_PREFERENCES_QUERY_KEY as aliasPrefs } from '@/drive';",
          'export type Item = DriveItem;',
          'export const refs = [DRIVE_PREFERENCES_QUERY_KEY, DriveRequestError, driveQueryKeys, sortDriveItems, driveItemExtension, driveSearchSortFor, searchHitToDriveItem, keys, aliasPrefs];',
          '',
        ].join('\n'),
      },
      {
        file: 'src/stores/contacts/contacts-store.ts',
        code: [
          "import { isDiskFullError } from '../../storage/disk-full';",
          "import { ALPHABET_LETTERS, getContactBucketLetter } from '../../contacts';",
          'export const refs = [isDiskFullError, ALPHABET_LETTERS, getContactBucketLetter];',
          '',
        ].join('\n'),
      },
      {
        file: 'src/contacts/types.ts',
        code: [
          "import type { components } from '@outpost/api-client';",
          "export type AddressBook = components['schemas']['AddressBook'];",
          '',
        ].join('\n'),
      },
      {
        file: 'src/stores/tasks/tasks-store.test.ts',
        code: "import { createNodeSqliteDriver } from '../../storage/node-sqlite-adapter';\nexport const d = createNodeSqliteDriver;\n",
      },
      {
        file: 'src/stores/calendar/calendar-store.ts',
        code: [
          "import { isDiskFullError } from '../../storage/disk-full';",
          "import { isValidCivilDate } from '../../calendar-primitives/wall-clock';",
          "export const loadSibling = () => import('./calendar-prefetch');",
          'export const refs = [isDiskFullError, isValidCivilDate];',
          '',
        ].join('\n'),
      },
      {
        file: 'src/stores/calendar/calendar-store.test.ts',
        code: "import { createNodeSqliteDriver } from '../../storage/node-sqlite-adapter';\nexport const d = createNodeSqliteDriver;\n",
      },
    ];

    const allResults = lintCasesWithMobileEslint([
      ...bannedCases.map(({ file, code }) => ({ file, code })),
      ...allowedCases,
    ]);

    bannedCases.forEach((testCase, idx) => {
      const ruleIds = allResults[idx]?.ruleIds ?? [];
      expect({ code: testCase.code.trim(), ruleIds }).toEqual({
        code: testCase.code.trim(),
        ruleIds: expect.arrayContaining([testCase.expectedRule]),
      });
    });

    allowedCases.forEach((testCase, idx) => {
      const ruleIds = allResults[bannedCases.length + idx]?.ruleIds ?? [];
      expect({
        file: testCase.file,
        boundaryErrors: ruleIds.filter(
          (r) => r === 'no-restricted-imports' || r === 'no-restricted-syntax',
        ),
      }).toEqual({
        file: testCase.file,
        boundaryErrors: [],
      });
    });
  });
});
