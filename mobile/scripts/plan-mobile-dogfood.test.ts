/** @jest-environment node */
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  PlannerError,
  createGitAdapter,
  createGitHubCiAdapter,
  createUpdatesStateAdapter,
  discoverMobilePackagePrefixes,
  isMobileRelevantPath,
  planMobileDogfood,
  selectVerifiedCandidate,
  verifySubstantiveCiRun,
} from './plan-mobile-dogfood.mjs';
import type {
  CiAdapter,
  GitAdapter,
  WorkflowJobRecord,
  WorkflowRunRecord,
} from './plan-mobile-dogfood.mjs';
import type { DeliveryStateRecord, FingerprintRecord } from './updates-client.mjs';

const SHA_C0 = '0000000000000000000000000000000000000000'.replace(/^0/, 'c');
const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SHA_OFF_MAIN = 'dddddddddddddddddddddddddddddddddddddddd';

function makeCiRun(overrides: Partial<WorkflowRunRecord> = {}): WorkflowRunRecord {
  return {
    id: 1001,
    name: 'CI',
    path: '.github/workflows/ci.yml',
    workflow_id: 42,
    event: 'push',
    head_branch: 'main',
    head_sha: SHA_A,
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    repository: { full_name: 'tumbleweedlabs/outpost' },
    head_repository: { full_name: 'tumbleweedlabs/outpost' },
    ...overrides,
  };
}

function makeSubstantiveJobs(
  overrides: Record<string, Partial<WorkflowJobRecord>> = {},
  runAttempt = 1,
): WorkflowJobRecord[] {
  const names = [
    'plan',
    'go-vet',
    'go-app (1/4)',
    'all-go',
    'build-binaries',
    'contract-scripts',
    'contract-web',
    'contract-checks',
    'mobile-checks',
    'mobile-unit (1/2)',
    'mobile-unit (2/2)',
    'mobile-integration',
    'mobile-native-tests',
    'drive-checks',
    'drive-macos-checks',
    'e2e (1/10)',
    'all-contract',
    'report-main-flakes',
    'vps-edge-build',
    'vps-edge-promote',
  ];
  return names.map((name) => ({
    name,
    status: 'completed',
    conclusion: 'success',
    run_attempt: runAttempt,
    ...overrides[name],
  }));
}

function makeDocsOnlyJobs(runAttempt = 1): WorkflowJobRecord[] {
  return [
    { name: 'plan', status: 'completed', conclusion: 'success', run_attempt: runAttempt },
    { name: 'go-vet', status: 'completed', conclusion: 'skipped', run_attempt: runAttempt },
    { name: 'go-app (1/1)', status: 'completed', conclusion: 'skipped', run_attempt: runAttempt },
    { name: 'all-go', status: 'completed', conclusion: 'success', run_attempt: runAttempt },
    { name: 'build-binaries', status: 'completed', conclusion: 'skipped', run_attempt: runAttempt },
    { name: 'mobile-checks', status: 'completed', conclusion: 'skipped', run_attempt: runAttempt },
    {
      name: 'mobile-unit (1/1)',
      status: 'completed',
      conclusion: 'skipped',
      run_attempt: runAttempt,
    },
    {
      name: 'mobile-integration',
      status: 'completed',
      conclusion: 'skipped',
      run_attempt: runAttempt,
    },
    { name: 'all-contract', status: 'completed', conclusion: 'success', run_attempt: runAttempt },
    {
      name: 'report-main-flakes',
      status: 'completed',
      conclusion: 'skipped',
      run_attempt: runAttempt,
    },
    { name: 'vps-edge-build', status: 'completed', conclusion: 'skipped', run_attempt: runAttempt },
    {
      name: 'vps-edge-promote',
      status: 'completed',
      conclusion: 'skipped',
      run_attempt: runAttempt,
    },
  ];
}

describe('verifySubstantiveCiRun', () => {
  it('accepts a substantive push-to-main CI run even when report-main-flakes and vps-edge jobs fail', () => {
    const run = makeCiRun({ conclusion: 'failure' });
    const jobs = makeSubstantiveJobs({
      'report-main-flakes': { conclusion: 'failure' },
      'vps-edge-build': { conclusion: 'failure' },
      'vps-edge-promote': { conclusion: 'skipped' },
    });

    const result = verifySubstantiveCiRun({
      run,
      jobs,
      expectedSha: SHA_A,
      expectedRunId: 1001,
      expectedRunAttempt: 1,
      expectedWorkflowId: 42,
    });

    expect(result.ok).toBe(true);
    expect(result.reasonCode).toBe('substantive_ci_passed');
    expect(result.headSha).toBe(SHA_A);
    expect(result.runId).toBe(1001);
    expect(result.runAttempt).toBe(1);
  });

  it('rejects docs-only CI runs even when all-go and all-contract report success', () => {
    const result = verifySubstantiveCiRun({
      run: makeCiRun({ head_sha: SHA_B }),
      jobs: makeDocsOnlyJobs(),
      expectedSha: SHA_B,
    });

    expect(result.ok).toBe(false);
    expect(result.reasonCode).toBe('docs_only_ci_run');
  });

  it('rejects runs where all-go, all-contract, or a mobile-unit shard failed or stayed incomplete', () => {
    const failedContract = verifySubstantiveCiRun({
      run: makeCiRun({ conclusion: 'failure' }),
      jobs: makeSubstantiveJobs({
        'mobile-unit (2/2)': { conclusion: 'failure' },
        'all-contract': { conclusion: 'failure' },
      }),
    });
    expect(failedContract.ok).toBe(false);
    expect(failedContract.reasonCode).toBe('ci_gates_failed');

    const incompleteGo = verifySubstantiveCiRun({
      run: makeCiRun({ status: 'in_progress', conclusion: null }),
      jobs: makeSubstantiveJobs({
        'all-go': { status: 'in_progress', conclusion: null },
      }),
    });
    expect(incompleteGo.ok).toBe(false);
    expect(incompleteGo.reasonCode).toBe('ci_run_incomplete');
  });

  it('enforces exact upstream repo, workflow path/name/id, push event, main branch, SHA, and attempt', () => {
    const jobs = makeSubstantiveJobs();

    expect(
      verifySubstantiveCiRun({
        run: makeCiRun({ head_repository: { full_name: 'attacker/outpost' } }),
        jobs,
      }).reasonCode,
    ).toBe('invalid_repository');

    expect(
      verifySubstantiveCiRun({
        run: makeCiRun({ path: '.github/workflows/ci.yml@main' }),
        jobs,
      }).ok,
    ).toBe(true);

    expect(
      verifySubstantiveCiRun({
        run: makeCiRun({ path: '.github/workflows/ci.yml@refs/heads/main' }),
        jobs,
      }).ok,
    ).toBe(true);

    expect(
      verifySubstantiveCiRun({
        run: makeCiRun({ path: '.github/workflows/other.yml@main' }),
        jobs,
      }).reasonCode,
    ).toBe('invalid_workflow');

    expect(
      verifySubstantiveCiRun({
        run: makeCiRun({ path: '.github/workflows/other.yml' }),
        jobs,
      }).reasonCode,
    ).toBe('invalid_workflow');

    expect(
      verifySubstantiveCiRun({
        run: makeCiRun({ event: 'pull_request' }),
        jobs,
      }).reasonCode,
    ).toBe('invalid_event');

    expect(
      verifySubstantiveCiRun({
        run: makeCiRun({ head_branch: 'feat/branch' }),
        jobs,
      }).reasonCode,
    ).toBe('invalid_branch');

    expect(
      verifySubstantiveCiRun({
        run: makeCiRun({ head_sha: SHA_B }),
        jobs,
        expectedSha: SHA_A,
      }).reasonCode,
    ).toBe('sha_mismatch');

    expect(
      verifySubstantiveCiRun({
        run: makeCiRun({ run_attempt: 2 }),
        jobs: makeSubstantiveJobs({}, 1),
        expectedRunAttempt: 2,
      }).reasonCode,
    ).toBe('attempt_jobs_mismatch');
  });
});

function makeLinearGitAdapter(commitsOldestToNewest: readonly string[]): GitAdapter {
  const indexBySha = new Map<string, number>();
  commitsOldestToNewest.forEach((sha, idx) => indexBySha.set(sha, idx));
  const head = commitsOldestToNewest[commitsOldestToNewest.length - 1] ?? null;

  return {
    resolveCommit(ref) {
      if (ref === 'origin/main' || ref === 'HEAD' || ref === 'main') {
        return head;
      }
      return indexBySha.has(ref) ? ref : null;
    },
    commitExists(sha) {
      return indexBySha.has(sha);
    },
    isAncestor(ancestorSha, descendantSha) {
      const a = indexBySha.get(ancestorSha);
      const d = indexBySha.get(descendantSha);
      return a !== undefined && d !== undefined && a <= d;
    },
    listFirstParentCommits(ref, limit) {
      const start = this.resolveCommit(ref);
      if (!start) return [];
      const startIdx = indexBySha.get(start);
      if (startIdx === undefined) return [];
      const out: string[] = [];
      for (let i = startIdx; i >= 0 && out.length < limit; i -= 1) {
        const sha = commitsOldestToNewest[i];
        if (sha) out.push(sha);
      }
      return out;
    },
    diffNameOnly() {
      return { ok: true, paths: [] };
    },
    readFileAtCommit() {
      return null;
    },
  };
}

function makeMemoryCiAdapter(
  entries: readonly { run: WorkflowRunRecord; jobs: readonly WorkflowJobRecord[] }[],
): CiAdapter {
  const byRunId = new Map<number, { run: WorkflowRunRecord; jobs: readonly WorkflowJobRecord[] }>();
  for (const entry of entries) {
    byRunId.set(entry.run.id, entry);
  }
  return {
    async getWorkflowRun(runId) {
      return byRunId.get(runId)?.run ?? null;
    },
    async listRunAttemptJobs(runId, runAttempt) {
      const entry = byRunId.get(runId);
      if (!entry) return [];
      return entry.jobs.filter((j) => j.run_attempt === undefined || j.run_attempt === runAttempt);
    },
    async listWorkflowRunsForSha(sha) {
      return entries.filter((e) => e.run.head_sha === sha).map((e) => e.run);
    },
  };
}

describe('selectVerifiedCandidate', () => {
  it('handles docs-after-code: rejects docs B workflow_run, accepts code A workflow_run, and picks code A on latest_main', async () => {
    const git = makeLinearGitAdapter([SHA_C0, SHA_A, SHA_B]);
    const ci = makeMemoryCiAdapter([
      { run: makeCiRun({ id: 200, head_sha: SHA_C0 }), jobs: makeSubstantiveJobs() },
      { run: makeCiRun({ id: 201, head_sha: SHA_A }), jobs: makeSubstantiveJobs() },
      { run: makeCiRun({ id: 202, head_sha: SHA_B }), jobs: makeDocsOnlyJobs() },
    ]);

    const docsWorkflowRun = await selectVerifiedCandidate({
      mode: 'workflow_run',
      ci,
      git,
      mainRef: 'origin/main',
      runId: 202,
      runAttempt: 1,
      candidateSha: SHA_B,
    });
    expect(docsWorkflowRun.ok).toBe(false);
    expect(docsWorkflowRun.reasonCode).toBe('docs_only_ci_run');

    const codeWorkflowRun = await selectVerifiedCandidate({
      mode: 'workflow_run',
      ci,
      git,
      mainRef: 'origin/main',
      runId: 201,
      runAttempt: 1,
      candidateSha: SHA_A,
    });
    expect(codeWorkflowRun.ok).toBe(true);
    expect(codeWorkflowRun.candidateSha).toBe(SHA_A);
    expect(codeWorkflowRun.runId).toBe(201);

    const schedulePick = await selectVerifiedCandidate({
      mode: 'latest_main',
      ci,
      git,
      mainRef: 'origin/main',
    });
    expect(schedulePick.ok).toBe(true);
    expect(schedulePick.candidateSha).toBe(SHA_A);
    expect(schedulePick.skippedCommits).toEqual([
      expect.objectContaining({ sha: SHA_B, reasonCode: 'docs_only_ci_run' }),
    ]);
  });

  it('handles failed earlier code with green docs: rejects B and A explicitly, and falls back only to verified C0 on latest_main', async () => {
    const git = makeLinearGitAdapter([SHA_C0, SHA_A, SHA_B]);
    const ci = makeMemoryCiAdapter([
      { run: makeCiRun({ id: 300, head_sha: SHA_C0 }), jobs: makeSubstantiveJobs() },
      {
        run: makeCiRun({ id: 301, head_sha: SHA_A, conclusion: 'failure' }),
        jobs: makeSubstantiveJobs({ 'all-contract': { conclusion: 'failure' } }),
      },
      { run: makeCiRun({ id: 302, head_sha: SHA_B }), jobs: makeDocsOnlyJobs() },
    ]);

    const explicitDocs = await selectVerifiedCandidate({
      mode: 'candidate_sha',
      ci,
      git,
      mainRef: 'origin/main',
      candidateSha: SHA_B,
    });
    expect(explicitDocs.ok).toBe(false);
    expect(explicitDocs.reasonCode).toBe('docs_only_ci_run');

    const explicitFailedCode = await selectVerifiedCandidate({
      mode: 'candidate_sha',
      ci,
      git,
      mainRef: 'origin/main',
      candidateSha: SHA_A,
    });
    expect(explicitFailedCode.ok).toBe(false);
    expect(explicitFailedCode.reasonCode).toBe('ci_gates_failed');

    const schedulePick = await selectVerifiedCandidate({
      mode: 'latest_main',
      ci,
      git,
      mainRef: 'origin/main',
    });
    expect(schedulePick.ok).toBe(true);
    expect(schedulePick.candidateSha).toBe(SHA_C0);
    expect(schedulePick.skippedCommits.map((c) => [c.sha, c.reasonCode])).toEqual([
      [SHA_B, 'docs_only_ci_run'],
      [SHA_A, 'ci_gates_failed'],
    ]);
  });

  it('rejects explicit candidate_sha commits that are not on main ancestry', async () => {
    const git = makeLinearGitAdapter([SHA_C0, SHA_A]);
    const ci = makeMemoryCiAdapter([
      { run: makeCiRun({ id: 400, head_sha: SHA_OFF_MAIN }), jobs: makeSubstantiveJobs() },
    ]);

    const offMain = await selectVerifiedCandidate({
      mode: 'candidate_sha',
      ci,
      git,
      mainRef: 'origin/main',
      candidateSha: SHA_OFF_MAIN,
    });
    expect(offMain.ok).toBe(false);
    expect(offMain.reasonCode).toBe('not_on_main_branch');
  });
});

const FP_IOS_1 = '1111111111111111111111111111111111111111';
const FP_ANDROID_1 = '2222222222222222222222222222222222222222';
const BASE_UPLOADED_AT = '2026-01-01T00:00:00.000Z';
const DAY_10_NOW = '2026-01-11T00:00:00.000Z';

function makeFingerprintRecord(
  platform: 'ios' | 'android',
  overrides: Partial<FingerprintRecord> = {},
): FingerprintRecord {
  return {
    platform,
    fingerprint: platform === 'ios' ? FP_IOS_1 : FP_ANDROID_1,
    buildNumber: 40_000_100,
    nativeGitSha: SHA_C0,
    uploadedAt: BASE_UPLOADED_AT,
    nativeSequence: 1,
    ...overrides,
  };
}

function makeDeliveryStateRecord(
  platform: 'ios' | 'android',
  overrides: Partial<DeliveryStateRecord> = {},
): DeliveryStateRecord {
  return {
    platform,
    lastDeliveredGitSha: SHA_C0,
    lastDeliveredKind: 'native',
    deliverySequence: 1,
    runtimeVersion: platform === 'ios' ? FP_IOS_1 : FP_ANDROID_1,
    buildNumber: 40_000_100,
    updatedAt: BASE_UPLOADED_AT,
    ...overrides,
  };
}

function makeRichGitAdapter({
  commits,
  diffs = {},
  filesAtCommit = {},
  divergedPairs = [],
}: {
  commits: readonly string[];
  diffs?: Record<string, { ok: true; paths: readonly string[] } | { ok: false; error: string }>;
  filesAtCommit?: Record<string, Record<string, string>>;
  divergedPairs?: readonly (readonly [string, string])[];
}): GitAdapter {
  const base = makeLinearGitAdapter(commits);
  const divergedSet = new Set(divergedPairs.flatMap(([a, b]) => [`${a}:${b}`, `${b}:${a}`]));
  return {
    ...base,
    commitExists(sha) {
      if (base.commitExists(sha)) return true;
      return divergedPairs.some(([a, b]) => a === sha || b === sha);
    },
    isAncestor(ancestorSha, descendantSha) {
      if (divergedSet.has(`${ancestorSha}:${descendantSha}`)) {
        return false;
      }
      return base.isAncestor(ancestorSha, descendantSha);
    },
    diffNameOnly(baseSha, headSha) {
      const key = `${baseSha}..${headSha}`;
      return diffs[key] ?? { ok: true, paths: [] };
    },
    readFileAtCommit(sha, filePath) {
      return filesAtCommit[sha]?.[filePath] ?? null;
    },
  };
}

describe('discoverMobilePackagePrefixes & isMobileRelevantPath', () => {
  it('discovers shared packages from mobile/package.json and classifies mobile paths accurately', () => {
    const pkgJson = JSON.stringify({
      dependencies: {
        '@outpost/api-client': 'file:../packages/api-client',
        '@outpost/custom-shared': 'file:../packages/custom-shared',
        '@outpost/traversal': 'file:../packages/../secret',
      },
    });
    const prefixes = discoverMobilePackagePrefixes(pkgJson);
    expect(prefixes).toContain('packages/api-client/');
    expect(prefixes).toContain('packages/design-tokens/');
    expect(prefixes).toContain('packages/custom-shared/');
    expect(prefixes).not.toContain('packages/../secret/');

    expect(isMobileRelevantPath('mobile/src/App.tsx', prefixes)).toBe(true);
    expect(isMobileRelevantPath('packages/custom-shared/src/index.ts', prefixes)).toBe(true);
    expect(isMobileRelevantPath('packages/design-tokens/src/tokens.ts', prefixes)).toBe(true);
    expect(isMobileRelevantPath('.node-version', prefixes)).toBe(true);
    expect(isMobileRelevantPath('internal/mail/store.go', prefixes)).toBe(false);
    expect(isMobileRelevantPath('web/src/App.tsx', prefixes)).toBe(false);
    expect(isMobileRelevantPath('docs/guide.md', prefixes)).toBe(false);
    expect(isMobileRelevantPath('packages/web-only/index.ts', prefixes)).toBe(false);
  });
});

describe('planMobileDogfood cumulative diff and git ancestry', () => {
  it('skips when cumulative diff has no mobile or shared package changes', () => {
    const git = makeRichGitAdapter({
      commits: [SHA_C0, SHA_A],
      diffs: {
        [`${SHA_C0}..${SHA_A}`]: {
          ok: true,
          paths: ['internal/mail/service.go', 'web/src/App.tsx', 'docs/x.md'],
        },
      },
    });

    const plan = planMobileDogfood({
      candidateSha: SHA_A,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios'),
        android: makeFingerprintRecord('android'),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios'),
        android: makeDeliveryStateRecord('android'),
      },
      git,
      now: DAY_10_NOW,
    });

    expect(plan.shouldDeliverAny).toBe(false);
    expect(plan.platforms.ios.action).toBe('skip');
    expect(plan.platforms.ios.reasonCode).toBe('no_relevant_changes');
    expect(plan.platforms.android.action).toBe('skip');
    expect(plan.platforms.android.reasonCode).toBe('no_relevant_changes');
  });

  it('delivers OTA when shared package consumed by mobile changes and fingerprints match', () => {
    const git = makeRichGitAdapter({
      commits: [SHA_C0, SHA_A],
      diffs: {
        [`${SHA_C0}..${SHA_A}`]: { ok: true, paths: ['packages/notes-editor-core/src/text.ts'] },
      },
    });

    const plan = planMobileDogfood({
      candidateSha: SHA_A,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios'),
        android: makeFingerprintRecord('android'),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios'),
        android: makeDeliveryStateRecord('android'),
      },
      git,
      now: DAY_10_NOW,
    });

    expect(plan.shouldDeliverAny).toBe(true);
    expect(plan.otaPlatforms).toEqual(['ios', 'android']);
    expect(plan.otaCreatedAt).toBe(DAY_10_NOW);
    expect(plan.platforms.ios.action).toBe('ota');
    expect(plan.platforms.ios.reasonCode).toBe('ota_relevant_changes');
    expect(plan.platforms.ios.matchedPaths).toEqual(['packages/notes-editor-core/src/text.ts']);
  });

  it('computes otaCreatedAt strictly later than max(nowMs, latest uploadedAt/updatedAt + 1000ms)', () => {
    const git = makeRichGitAdapter({ commits: [SHA_C0, SHA_A] });

    // Case 1: nowMs is later than all stored timestamps -> uses exact UTC nowMs.
    const newerNow = '2026-03-02T12:34:56.789Z';
    const planNormal = planMobileDogfood({
      candidateSha: SHA_A,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios', { uploadedAt: '2026-03-01T10:00:00Z' }),
        android: makeFingerprintRecord('android', { uploadedAt: '2026-03-01T11:00:00Z' }),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios', { updatedAt: '2026-03-01T12:00:00Z' }),
        android: makeDeliveryStateRecord('android', { updatedAt: '2026-03-01T12:05:00Z' }),
      },
      git,
      now: newerNow,
      forceOta: true,
    });
    expect(planNormal.otaCreatedAt).toBe(newerNow);

    // Case 2: nowMs is equal to or behind latest stored uploadedAt (e.g. native build finished with
    // clock skew or rapid repeated force_ota on same SHA) -> strictly latestStored + 1000ms.
    const planAfterNative = planMobileDogfood({
      candidateSha: SHA_A,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios', { uploadedAt: '2026-03-02T12:35:00.000Z' }),
        android: makeFingerprintRecord('android', { uploadedAt: '2026-03-01T11:00:00.000Z' }),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios', { updatedAt: '2026-03-02T12:34:59.500Z' }),
        android: makeDeliveryStateRecord('android', { updatedAt: '2026-03-01T12:05:00.000Z' }),
      },
      git,
      now: '2026-03-02T12:35:00.000Z',
      forceOta: true,
    });
    expect(planAfterNative.otaCreatedAt).toBe('2026-03-02T12:35:01.000Z');

    // Case 3: latest deliveryState.updatedAt is newer than uploadedAt and within 1000ms of nowMs.
    const planRapidForceOta = planMobileDogfood({
      candidateSha: SHA_A,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios', { uploadedAt: '2026-03-01T10:00:00.000Z' }),
        android: makeFingerprintRecord('android', { uploadedAt: '2026-03-01T11:00:00.000Z' }),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios', { updatedAt: '2026-03-02T12:35:10.400Z' }),
        android: makeDeliveryStateRecord('android', { updatedAt: '2026-03-02T12:35:08.000Z' }),
      },
      git,
      now: '2026-03-02T12:35:10.800Z',
      forceOta: true,
    });
    expect(planRapidForceOta.otaCreatedAt).toBe('2026-03-02T12:35:11.400Z');
  });

  it('fails closed to deliver on git diff error or missing base commit', () => {
    const gitDiffErr = makeRichGitAdapter({
      commits: [SHA_C0, SHA_A],
      diffs: {
        [`${SHA_C0}..${SHA_A}`]: { ok: false, error: 'git diff failed' },
      },
    });
    const planErr = planMobileDogfood({
      candidateSha: SHA_A,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios'),
        android: makeFingerprintRecord('android'),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios'),
        android: makeDeliveryStateRecord('android'),
      },
      git: gitDiffErr,
      now: DAY_10_NOW,
    });
    expect(planErr.platforms.ios.action).toBe('ota');
    expect(planErr.platforms.ios.reasonCode).toBe('fail_closed_diff_error');

    const missingBaseSha = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const gitMissingBase = makeRichGitAdapter({ commits: [SHA_A] });
    const planMissingBase = planMobileDogfood({
      candidateSha: SHA_A,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios', { nativeGitSha: missingBaseSha }),
        android: makeFingerprintRecord('android', { nativeGitSha: missingBaseSha }),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios', { lastDeliveredGitSha: missingBaseSha }),
        android: makeDeliveryStateRecord('android', { lastDeliveredGitSha: missingBaseSha }),
      },
      git: gitMissingBase,
      now: DAY_10_NOW,
    });
    expect(planMissingBase.platforms.ios.action).toBe('ota');
    expect(planMissingBase.platforms.ios.reasonCode).toBe('fail_closed_missing_base');
  });

  it('skips stale ancestor commits and throws PlannerError on diverged history', () => {
    const git = makeRichGitAdapter({
      commits: [SHA_C0, SHA_A, SHA_B],
      divergedPairs: [[SHA_OFF_MAIN, SHA_A]],
    });

    const stalePlan = planMobileDogfood({
      candidateSha: SHA_A,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios', { nativeGitSha: SHA_C0 }),
        android: makeFingerprintRecord('android', { nativeGitSha: SHA_B }),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios', {
          lastDeliveredGitSha: SHA_B,
          lastDeliveredKind: 'ota',
        }),
        android: makeDeliveryStateRecord('android', { lastDeliveredGitSha: SHA_C0 }),
      },
      git,
      now: DAY_10_NOW,
    });
    expect(stalePlan.shouldDeliverAny).toBe(false);
    expect(stalePlan.platforms.ios.action).toBe('skip');
    expect(stalePlan.platforms.ios.reasonCode).toBe('stale_ancestor');
    expect(stalePlan.platforms.android.action).toBe('skip');
    expect(stalePlan.platforms.android.reasonCode).toBe('stale_native_ancestor');

    expect(() =>
      planMobileDogfood({
        candidateSha: SHA_A,
        computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
        fingerprints: {
          ios: makeFingerprintRecord('ios'),
          android: makeFingerprintRecord('android'),
        },
        deliveryState: {
          ios: makeDeliveryStateRecord('ios', { lastDeliveredGitSha: SHA_OFF_MAIN }),
          android: makeDeliveryStateRecord('android'),
        },
        git,
        now: DAY_10_NOW,
      }),
    ).toThrow(PlannerError);
  });
});

const FP_IOS_2 = '3333333333333333333333333333333333333333';
const FP_ANDROID_2 = '4444444444444444444444444444444444444444';

describe('planMobileDogfood fingerprint routing, 60-day renewal, retries, and delayed native completion', () => {
  it('bootstraps both platforms to native when no fingerprints are registered yet', () => {
    const git = makeRichGitAdapter({ commits: [SHA_A] });

    const plan = planMobileDogfood({
      candidateSha: SHA_A,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {},
      deliveryState: {},
      git,
      now: DAY_10_NOW,
    });

    expect(plan.shouldDeliverAny).toBe(true);
    expect(plan.nativePlatforms).toEqual(['ios', 'android']);
    expect(plan.otaPlatforms).toEqual([]);
    expect(plan.minBuildNumber).toBe(0);
    expect(plan.platforms.ios.reasonCode).toBe('bootstrap_no_fingerprint');
    expect(plan.platforms.ios.nextNativeSequence).toBe(1);
    expect(plan.platforms.android.reasonCode).toBe('bootstrap_no_fingerprint');
    expect(plan.platforms.android.nextNativeSequence).toBe(1);
  });

  it('enforces exact 60-day renewal boundary independently per platform using injectable clock', () => {
    const git = makeRichGitAdapter({ commits: [SHA_C0] });
    // Jan has 31 days, Feb 2026 has 28 days => 59 days = 2026-03-01T00:00:00Z,
    // so 59d 23h 59m 59.999s is 2026-03-01T23:59:59.999Z and exact 60d is 2026-03-02T00:00:00.000Z.
    const justUnder60d = '2026-03-01T23:59:59.999Z';
    const exact60d = '2026-03-02T00:00:00.000Z';

    const beforeBoundary = planMobileDogfood({
      candidateSha: SHA_C0,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios', { uploadedAt: BASE_UPLOADED_AT }),
        android: makeFingerprintRecord('android', { uploadedAt: BASE_UPLOADED_AT }),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios'),
        android: makeDeliveryStateRecord('android'),
      },
      git,
      now: justUnder60d,
    });
    expect(beforeBoundary.shouldDeliverAny).toBe(false);
    expect(beforeBoundary.platforms.ios.renewalDue).toBe(false);
    expect(beforeBoundary.platforms.ios.action).toBe('skip');
    expect(beforeBoundary.platforms.ios.reasonCode).toBe('already_delivered');

    const atExactBoundary = planMobileDogfood({
      candidateSha: SHA_C0,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios', {
          uploadedAt: BASE_UPLOADED_AT,
          nativeSequence: 3,
          buildNumber: 40_000_500,
        }),
        android: makeFingerprintRecord('android', {
          uploadedAt: '2026-02-20T00:00:00.000Z',
          nativeSequence: 4,
          buildNumber: 40_000_600,
        }),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios'),
        android: makeDeliveryStateRecord('android'),
      },
      git,
      now: exact60d,
    });
    expect(atExactBoundary.shouldDeliverAny).toBe(true);
    expect(atExactBoundary.nativePlatforms).toEqual(['ios']);
    expect(atExactBoundary.skippedPlatforms).toEqual(['android']);
    expect(atExactBoundary.platforms.ios.action).toBe('native');
    expect(atExactBoundary.platforms.ios.reasonCode).toBe('renewal_60d_expired');
    expect(atExactBoundary.platforms.ios.renewalDue).toBe(true);
    expect(atExactBoundary.platforms.ios.nativeAgeDays).toBe(60);
    expect(atExactBoundary.platforms.ios.nextNativeSequence).toBe(4);
    expect(atExactBoundary.platforms.ios.minBuildNumber).toBe(40_000_500);
    expect(atExactBoundary.minBuildNumber).toBe(40_000_600);
    expect(atExactBoundary.platforms.android.action).toBe('skip');
    expect(atExactBoundary.platforms.android.renewalDue).toBe(false);

    const malformedTimestamp = planMobileDogfood({
      candidateSha: SHA_C0,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios', { uploadedAt: 'not-a-timestamp' }),
        android: makeFingerprintRecord('android', { uploadedAt: BASE_UPLOADED_AT }),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios'),
        android: makeDeliveryStateRecord('android'),
      },
      git,
      now: DAY_10_NOW,
    });
    expect(malformedTimestamp.platforms.ios.action).toBe('native');
    expect(malformedTimestamp.platforms.ios.reasonCode).toBe('fail_closed_invalid_uploaded_at');
    expect(malformedTimestamp.platforms.android.action).toBe('skip');
  });

  it('handles partial iOS-success / Android-failure retry by re-delivering only Android', () => {
    const git = makeRichGitAdapter({
      commits: [SHA_C0, SHA_A],
      diffs: {
        [`${SHA_C0}..${SHA_A}`]: { ok: true, paths: ['mobile/src/screens/Settings.tsx'] },
      },
    });

    // OTA retry: iOS already delivered SHA_A; Android failed and remains at SHA_C0.
    const otaRetry = planMobileDogfood({
      candidateSha: SHA_A,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios'),
        android: makeFingerprintRecord('android'),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios', {
          lastDeliveredGitSha: SHA_A,
          lastDeliveredKind: 'ota',
          deliverySequence: 5,
        }),
        android: makeDeliveryStateRecord('android', {
          lastDeliveredGitSha: SHA_C0,
          lastDeliveredKind: 'ota',
          deliverySequence: 4,
        }),
      },
      git,
      now: DAY_10_NOW,
    });
    expect(otaRetry.otaPlatforms).toEqual(['android']);
    expect(otaRetry.skippedPlatforms).toEqual(['ios']);
    expect(otaRetry.platforms.ios.action).toBe('skip');
    expect(otaRetry.platforms.ios.reasonCode).toBe('already_delivered');
    expect(otaRetry.platforms.android.action).toBe('ota');
    expect(otaRetry.platforms.android.nextPublishSequence).toBe(5);

    // Native retry: iOS uploaded FP_IOS_2 at SHA_A; Android failed and still has FP_ANDROID_1 at SHA_C0.
    const nativeRetry = planMobileDogfood({
      candidateSha: SHA_A,
      computedFingerprints: { ios: FP_IOS_2, android: FP_ANDROID_2 },
      fingerprints: {
        ios: makeFingerprintRecord('ios', {
          fingerprint: FP_IOS_2,
          nativeGitSha: SHA_A,
          buildNumber: 40_000_200,
          nativeSequence: 2,
        }),
        android: makeFingerprintRecord('android', {
          fingerprint: FP_ANDROID_1,
          nativeGitSha: SHA_C0,
          buildNumber: 40_000_100,
          nativeSequence: 1,
        }),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios', {
          lastDeliveredGitSha: SHA_A,
          lastDeliveredKind: 'native',
          deliverySequence: 6,
          buildNumber: 40_000_200,
        }),
        android: makeDeliveryStateRecord('android', {
          lastDeliveredGitSha: SHA_C0,
          lastDeliveredKind: 'native',
          deliverySequence: 4,
          buildNumber: 40_000_100,
        }),
      },
      git,
      now: DAY_10_NOW,
    });
    expect(nativeRetry.nativePlatforms).toEqual(['android']);
    expect(nativeRetry.skippedPlatforms).toEqual(['ios']);
    expect(nativeRetry.platforms.android.reasonCode).toBe('fingerprint_changed');
    expect(nativeRetry.platforms.android.nextNativeSequence).toBe(2);
    expect(nativeRetry.platforms.android.minBuildNumber).toBe(40_000_100);
    expect(nativeRetry.minBuildNumber).toBe(40_000_200);
  });

  it('handles delayed native completion cleanly without losing subsequent JS changes or regressing', () => {
    const git = makeRichGitAdapter({
      commits: [SHA_C0, SHA_A, SHA_B],
      diffs: {
        [`${SHA_A}..${SHA_B}`]: { ok: true, paths: ['mobile/src/mail/Inbox.tsx'] },
      },
    });

    // Delayed native build for SHA_A (FP_2) registered with nativeSequence=2 while deliverySequence=8.
    // Subsequent JS-only commit SHA_B (same FP_2) must route to OTA with nextPublishSequence=9
    // and independent nextNativeSequence=3.
    const afterDelayedNative = planMobileDogfood({
      candidateSha: SHA_B,
      computedFingerprints: { ios: FP_IOS_2, android: FP_ANDROID_2 },
      fingerprints: {
        ios: makeFingerprintRecord('ios', {
          fingerprint: FP_IOS_2,
          nativeGitSha: SHA_A,
          nativeSequence: 2,
          buildNumber: 40_000_300,
        }),
        android: makeFingerprintRecord('android', {
          fingerprint: FP_ANDROID_2,
          nativeGitSha: SHA_A,
          nativeSequence: 2,
          buildNumber: 40_000_300,
        }),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios', {
          lastDeliveredGitSha: SHA_A,
          lastDeliveredKind: 'native',
          deliverySequence: 8,
        }),
        android: makeDeliveryStateRecord('android', {
          lastDeliveredGitSha: SHA_A,
          lastDeliveredKind: 'native',
          deliverySequence: 8,
        }),
      },
      git,
      now: DAY_10_NOW,
    });
    expect(afterDelayedNative.otaPlatforms).toEqual(['ios', 'android']);
    expect(afterDelayedNative.platforms.ios.nextPublishSequence).toBe(9);
    expect(afterDelayedNative.platforms.ios.nextNativeSequence).toBe(3);

    // Out-of-order delayed run for SHA_A after SHA_B was already delivered must skip without regressing.
    const lateOldRun = planMobileDogfood({
      candidateSha: SHA_A,
      computedFingerprints: { ios: FP_IOS_2, android: FP_ANDROID_2 },
      fingerprints: {
        ios: makeFingerprintRecord('ios', {
          fingerprint: FP_IOS_2,
          nativeGitSha: SHA_A,
          nativeSequence: 2,
        }),
        android: makeFingerprintRecord('android', {
          fingerprint: FP_ANDROID_2,
          nativeGitSha: SHA_A,
          nativeSequence: 2,
        }),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios', {
          lastDeliveredGitSha: SHA_B,
          lastDeliveredKind: 'ota',
          deliverySequence: 9,
        }),
        android: makeDeliveryStateRecord('android', {
          lastDeliveredGitSha: SHA_B,
          lastDeliveredKind: 'ota',
          deliverySequence: 9,
        }),
      },
      git,
      now: DAY_10_NOW,
    });
    expect(lateOldRun.shouldDeliverAny).toBe(false);
    expect(lateOldRun.platforms.ios.reasonCode).toBe('stale_ancestor');
    expect(lateOldRun.platforms.android.reasonCode).toBe('stale_ancestor');
  });
});

describe('planMobileDogfood force_native, force_ota safety, and repeated forced deliveries on same SHA', () => {
  it('supports repeated forced OTA and forced native deliveries on the same SHA with strictly higher monotonic sequences', () => {
    const git = makeRichGitAdapter({ commits: [SHA_C0] });

    const forcedOta1 = planMobileDogfood({
      candidateSha: SHA_C0,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios'),
        android: makeFingerprintRecord('android'),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios', { deliverySequence: 5 }),
        android: makeDeliveryStateRecord('android', { deliverySequence: 5 }),
      },
      git,
      now: DAY_10_NOW,
      forceOta: true,
    });
    expect(forcedOta1.otaPlatforms).toEqual(['ios', 'android']);
    expect(forcedOta1.platforms.ios.reasonCode).toBe('forced_ota');
    expect(forcedOta1.platforms.ios.nextPublishSequence).toBe(6);

    const forcedOta2 = planMobileDogfood({
      candidateSha: SHA_C0,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios'),
        android: makeFingerprintRecord('android'),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios', { deliverySequence: 6, lastDeliveredKind: 'ota' }),
        android: makeDeliveryStateRecord('android', {
          deliverySequence: 6,
          lastDeliveredKind: 'ota',
        }),
      },
      git,
      now: DAY_10_NOW,
      forceOta: true,
    });
    expect(forcedOta2.platforms.ios.nextPublishSequence).toBe(7);

    const forcedIosOnly = planMobileDogfood({
      candidateSha: SHA_C0,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios', { nativeSequence: 2, buildNumber: 40_000_200 }),
        android: makeFingerprintRecord('android', { nativeSequence: 2, buildNumber: 40_000_200 }),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios', { deliverySequence: 6 }),
        android: makeDeliveryStateRecord('android', { deliverySequence: 6 }),
      },
      git,
      now: DAY_10_NOW,
      forceNative: 'ios',
    });
    expect(forcedIosOnly.nativePlatforms).toEqual(['ios']);
    expect(forcedIosOnly.skippedPlatforms).toEqual(['android']);
    expect(forcedIosOnly.platforms.ios.reasonCode).toBe('forced_native');
    expect(forcedIosOnly.platforms.ios.nextNativeSequence).toBe(3);
    expect(forcedIosOnly.platforms.ios.minBuildNumber).toBe(40_000_200);
  });

  it('strictly forbids force_ota when fingerprint is missing or mismatched, and rejects conflicting force_native + force_ota', () => {
    const git = makeRichGitAdapter({ commits: [SHA_C0, SHA_A] });

    // Missing fingerprint on Android -> throws FORCE_OTA_MISSING_FINGERPRINT.
    let missingErr: unknown;
    try {
      planMobileDogfood({
        candidateSha: SHA_A,
        computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
        fingerprints: { ios: makeFingerprintRecord('ios') },
        deliveryState: { ios: makeDeliveryStateRecord('ios') },
        git,
        now: DAY_10_NOW,
        forceOta: true,
      });
    } catch (err) {
      missingErr = err;
    }
    expect(missingErr).toBeInstanceOf(PlannerError);
    expect((missingErr as PlannerError).code).toBe('FORCE_OTA_MISSING_FINGERPRINT');

    // Mismatched fingerprint on Android (even while iOS matches) -> throws FORCE_OTA_FINGERPRINT_MISMATCH.
    let mismatchErr: unknown;
    try {
      planMobileDogfood({
        candidateSha: SHA_A,
        computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_2 },
        fingerprints: {
          ios: makeFingerprintRecord('ios'),
          android: makeFingerprintRecord('android', { fingerprint: FP_ANDROID_1 }),
        },
        deliveryState: {
          ios: makeDeliveryStateRecord('ios'),
          android: makeDeliveryStateRecord('android'),
        },
        git,
        now: DAY_10_NOW,
        forceOta: true,
      });
    } catch (err) {
      mismatchErr = err;
    }
    expect(mismatchErr).toBeInstanceOf(PlannerError);
    expect((mismatchErr as PlannerError).code).toBe('FORCE_OTA_FINGERPRINT_MISMATCH');

    // Conflicting force_native="android" + force_ota=true -> throws CONFLICTING_FORCE_OPTIONS even if iOS fingerprint mismatched.
    let conflictErr: unknown;
    try {
      planMobileDogfood({
        candidateSha: SHA_A,
        computedFingerprints: { ios: FP_IOS_2, android: FP_ANDROID_1 },
        fingerprints: {
          ios: makeFingerprintRecord('ios', { fingerprint: FP_IOS_1 }),
          android: makeFingerprintRecord('android'),
        },
        deliveryState: {
          ios: makeDeliveryStateRecord('ios'),
          android: makeDeliveryStateRecord('android'),
        },
        git,
        now: DAY_10_NOW,
        forceNative: 'android',
        forceOta: true,
      });
    } catch (err) {
      conflictErr = err;
    }
    expect(conflictErr).toBeInstanceOf(PlannerError);
    expect((conflictErr as PlannerError).code).toBe('CONFLICTING_FORCE_OPTIONS');
  });

  it('never regresses behind lastDeliveredGitSha even when force_native or force_ota is requested', () => {
    const git = makeRichGitAdapter({ commits: [SHA_C0, SHA_A, SHA_B] });

    const forcedStale = planMobileDogfood({
      candidateSha: SHA_A,
      computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
      fingerprints: {
        ios: makeFingerprintRecord('ios'),
        android: makeFingerprintRecord('android'),
      },
      deliveryState: {
        ios: makeDeliveryStateRecord('ios', { lastDeliveredGitSha: SHA_B }),
        android: makeDeliveryStateRecord('android', { lastDeliveredGitSha: SHA_B }),
      },
      git,
      now: DAY_10_NOW,
      forceNative: 'both',
    });
    expect(forcedStale.shouldDeliverAny).toBe(false);
    expect(forcedStale.platforms.ios.action).toBe('skip');
    expect(forcedStale.platforms.ios.reasonCode).toBe('stale_ancestor');
  });
});

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = path.resolve(__dirname, 'plan-mobile-dogfood.mjs');

const realHttpFetch: typeof fetch = (input, init) =>
  new Promise((resolve, reject) => {
    const url = new URL(String(input));
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: init?.method ?? 'GET',
        headers: init?.headers as http.OutgoingHttpHeaders,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          resolve(
            new Response(body, {
              status: res.statusCode ?? 500,
              headers: Object.entries(res.headers).flatMap(([k, v]) =>
                v === undefined
                  ? []
                  : Array.isArray(v)
                    ? v.map((x) => [k, x] as [string, string])
                    : [[k, v] as [string, string]],
              ),
            }),
          );
        });
      },
    );
    req.on('error', reject);
    req.end();
  });

function initTempGitRepo(): {
  dir: string;
  commitFile: (relPath: string, content: string, message: string) => string;
  cleanup: () => void;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-dogfood-git-'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Outpost Test',
    GIT_AUTHOR_EMAIL: 'test@outpost.example',
    GIT_COMMITTER_NAME: 'Outpost Test',
    GIT_COMMITTER_EMAIL: 'test@outpost.example',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env: gitEnv, stdio: 'pipe' });

  const commitFile = (relPath: string, content: string, message: string): string => {
    const abs = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    execFileSync('git', ['add', relPath], { cwd: dir, env: gitEnv, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', message], { cwd: dir, env: gitEnv, stdio: 'pipe' });
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: dir,
      env: gitEnv,
      encoding: 'utf8',
    }).trim();
  };

  return {
    dir,
    commitFile,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function startStubHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind stub server'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            server.close((err) => (err ? rejClose(err) : resClose()));
          }),
      });
    });
  });
}

describe('plan-mobile-dogfood runtime constraints, real git adapter, HTTP adapters, and CLI', () => {
  it('uses Node built-ins and sibling zero-dep scripts only with zero mobile/node_modules imports', () => {
    const visited = new Set<string>();
    const queue = [SCRIPT_PATH];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);
      const source = fs.readFileSync(current, 'utf8');
      const importMatches = [...source.matchAll(/^\s*import\s+[\s\S]*?from\s+['"]([^'"]+)['"]/gm)];
      expect(importMatches.length).toBeGreaterThan(0);
      for (const match of importMatches) {
        const spec = match[1]!;
        if (spec.startsWith('./')) {
          expect(spec).toMatch(/^\.\/[A-Za-z0-9._-]+\.mjs$/);
          queue.push(path.resolve(path.dirname(current), spec));
        } else {
          expect(spec).toMatch(/^node:/);
        }
      }
      expect(source).not.toMatch(/\brequire\s*\(/);
    }
    expect(visited.has(path.resolve(__dirname, 'updates-client.mjs'))).toBe(true);
  });

  it('evaluates real git ancestry, cumulative diff, and mobile/package.json shared package discovery', () => {
    const repo = initTempGitRepo();
    try {
      const c0 = repo.commitFile(
        'mobile/package.json',
        JSON.stringify({
          name: 'outpost-mobile',
          dependencies: {
            '@outpost/custom-mobile-pkg': 'file:../packages/custom-mobile-pkg',
          },
        }),
        'initial mobile package.json',
      );
      const c1 = repo.commitFile('internal/mail/store.go', 'package mail\n', 'server-only change');
      const c2 = repo.commitFile(
        'packages/custom-mobile-pkg/src/index.ts',
        'export const v = 1;\n',
        'shared mobile package change',
      );
      const c3 = repo.commitFile('docs/guide.md', '# Docs\n', 'docs-only change');

      const git = createGitAdapter(repo.dir);

      expect(git.resolveCommit('HEAD')).toBe(c3);
      expect(git.listFirstParentCommits('HEAD', 10)).toEqual([c3, c2, c1, c0]);

      const serverOnlyPlan = planMobileDogfood({
        candidateSha: c1,
        computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
        fingerprints: {
          ios: makeFingerprintRecord('ios', { nativeGitSha: c0 }),
          android: makeFingerprintRecord('android', { nativeGitSha: c0 }),
        },
        deliveryState: {
          ios: makeDeliveryStateRecord('ios', { lastDeliveredGitSha: c0 }),
          android: makeDeliveryStateRecord('android', { lastDeliveredGitSha: c0 }),
        },
        git,
        now: DAY_10_NOW,
      });
      expect(serverOnlyPlan.shouldDeliverAny).toBe(false);
      expect(serverOnlyPlan.platforms.ios.reasonCode).toBe('no_relevant_changes');

      const cumulativePlan = planMobileDogfood({
        candidateSha: c3,
        computedFingerprints: { ios: FP_IOS_1, android: FP_ANDROID_1 },
        fingerprints: {
          ios: makeFingerprintRecord('ios', { nativeGitSha: c0 }),
          android: makeFingerprintRecord('android', { nativeGitSha: c0 }),
        },
        deliveryState: {
          ios: makeDeliveryStateRecord('ios', { lastDeliveredGitSha: c0 }),
          android: makeDeliveryStateRecord('android', { lastDeliveredGitSha: c0 }),
        },
        git,
        now: DAY_10_NOW,
      });
      expect(cumulativePlan.otaPlatforms).toEqual(['ios', 'android']);
      expect(cumulativePlan.platforms.ios.matchedPaths).toEqual([
        'packages/custom-mobile-pkg/src/index.ts',
      ]);
    } finally {
      repo.cleanup();
    }
  });

  it('fetches paginated GitHub CI jobs and updates-server state via built-in fetch adapters', async () => {
    const substJobs = makeSubstantiveJobs({}, 2);
    const page1Jobs = substJobs.slice(0, 10);
    const page2Jobs = substJobs.slice(10);

    const server = await startStubHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/repos/tumbleweedlabs/outpost/actions/runs/9001') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(makeCiRun({ id: 9001, head_sha: SHA_A, run_attempt: 2 })));
        return;
      }
      if (url.pathname === '/repos/tumbleweedlabs/outpost/actions/runs/9001/attempts/2/jobs') {
        const page = Number(url.searchParams.get('page') ?? '1');
        res.writeHead(200, {
          'content-type': 'application/json',
          ...(page === 1
            ? { link: `<${server.url}${url.pathname}?per_page=100&page=2>; rel="next"` }
            : {}),
        });
        res.end(JSON.stringify({ jobs: page === 1 ? page1Jobs : page2Jobs }));
        return;
      }
      if (url.pathname === '/api/fingerprints') {
        expect(req.headers.authorization).toBe('Bearer test-token');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ios: makeFingerprintRecord('ios') }));
        return;
      }
      if (url.pathname === '/api/delivery-state') {
        expect(req.headers.authorization).toBe('Bearer test-token');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ios: makeDeliveryStateRecord('ios') }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    try {
      const ci = createGitHubCiAdapter({
        repo: 'tumbleweedlabs/outpost',
        token: 'gh-test-token',
        apiBaseUrl: server.url,
        fetchImpl: realHttpFetch,
      });
      const selected = await selectVerifiedCandidate({
        mode: 'workflow_run',
        ci,
        runId: 9001,
        runAttempt: 2,
        candidateSha: SHA_A,
      });
      expect(selected.ok).toBe(true);
      expect(selected.candidateSha).toBe(SHA_A);
      expect(selected.runAttempt).toBe(2);

      const updates = createUpdatesStateAdapter({
        baseUrl: server.url,
        token: 'test-token',
        allowInsecureHttp: true,
        fetchImpl: realHttpFetch,
      });
      const fps = await updates.getFingerprints();
      const states = await updates.getDeliveryStates();
      expect(fps.ios?.fingerprint).toBe(FP_IOS_1);
      expect(states.ios?.lastDeliveredGitSha).toBe(SHA_C0);
    } finally {
      await server.close();
    }
  });

  it('retries GitHub API 408/429/5xx with Retry-After and timeout AbortSignal, and reuses updates-client retry/redirect guards', async () => {
    const ghDelays: number[] = [];
    const ghSignals: (AbortSignal | null | undefined)[] = [];
    let ghAttempts = 0;

    const fakeGhFetch: typeof fetch = async (_input, init) => {
      ghAttempts += 1;
      ghSignals.push(init?.signal);
      if (ghAttempts === 1) {
        return new Response('rate limited', {
          status: 429,
          headers: { 'retry-after': '2' },
        });
      }
      if (ghAttempts === 2) {
        return new Response('bad gateway', { status: 502 });
      }
      if (ghAttempts === 3) {
        return new Response('request timeout', { status: 408 });
      }
      return new Response(JSON.stringify(makeCiRun({ id: 7001, head_sha: SHA_A })), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const ci = createGitHubCiAdapter({
      repo: 'tumbleweedlabs/outpost',
      token: 'gh-token',
      fetchImpl: fakeGhFetch,
      timeoutMs: 30_000,
      maxAttempts: 4,
      baseDelayMs: 250,
      maxDelayMs: 10_000,
      sleep: async (ms) => {
        ghDelays.push(ms);
      },
      warn: () => undefined,
    });

    const run = await ci.getWorkflowRun(7001);
    expect(run?.id).toBe(7001);
    expect(ghAttempts).toBe(4);
    expect(ghDelays).toEqual([2000, 500, 1000]);
    for (const sig of ghSignals) {
      expect(sig).toBeDefined();
      expect(sig?.aborted).toBe(false);
    }

    // Non-retryable 403 fails immediately without sleeping.
    const forbiddenDelays: number[] = [];
    let forbiddenCalls = 0;
    const forbiddenCi = createGitHubCiAdapter({
      repo: 'tumbleweedlabs/outpost',
      fetchImpl: async () => {
        forbiddenCalls += 1;
        return new Response('forbidden', { status: 403 });
      },
      sleep: async (ms) => {
        forbiddenDelays.push(ms);
      },
      warn: () => undefined,
    });
    await expect(forbiddenCi.getWorkflowRun(7002)).rejects.toThrow(/HTTP 403/);
    expect(forbiddenCalls).toBe(1);
    expect(forbiddenDelays).toEqual([]);

    // createUpdatesStateAdapter delegates to updates-client.mjs (retries 503 with Retry-After,
    // sets redirect: 'error' and AbortSignal).
    const updDelays: number[] = [];
    let updAttempts = 0;
    let observedRedirect: RequestRedirect | undefined;
    let observedSignal: AbortSignal | null | undefined;
    const updates = createUpdatesStateAdapter({
      baseUrl: 'https://updates.example.test',
      token: 'upd-token',
      fetchImpl: async (_input, init) => {
        updAttempts += 1;
        observedRedirect = init?.redirect;
        observedSignal = init?.signal;
        if (updAttempts === 1) {
          return new Response('temporarily unavailable', {
            status: 503,
            headers: { 'retry-after': '1' },
          });
        }
        return new Response(JSON.stringify({ ios: makeFingerprintRecord('ios') }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      sleep: async (ms) => {
        updDelays.push(ms);
      },
      warn: () => undefined,
    });
    const fps = await updates.getFingerprints();
    expect(fps.ios?.fingerprint).toBe(FP_IOS_1);
    expect(updAttempts).toBe(2);
    expect(updDelays).toEqual([1000]);
    expect(observedRedirect).toBe('error');
    expect(observedSignal).toBeDefined();
  });

  it('defaults select-candidate --repo to process.cwd() and fails closed outside a git repository', () => {
    const repo = initTempGitRepo();
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-dogfood-nongit-'));
    try {
      const c0 = repo.commitFile('mobile/src/App.tsx', 'export const x = 1;\n', 'main commit');
      execFileSync('git', ['update-ref', 'refs/remotes/origin/main', c0], {
        cwd: repo.dir,
        stdio: 'pipe',
      });

      const ciRunPath = path.join(nonGitDir, 'ci-run.json');
      const ciJobsPath = path.join(nonGitDir, 'ci-jobs.json');
      fs.writeFileSync(ciRunPath, JSON.stringify(makeCiRun({ id: 800, head_sha: c0 })), 'utf8');
      fs.writeFileSync(ciJobsPath, JSON.stringify({ jobs: makeSubstantiveJobs() }), 'utf8');

      // Omitting --repo in a non-git cwd must still run verifyOnMainAncestry and fail closed.
      const nonGitRes = spawnSync(
        'node',
        [
          SCRIPT_PATH,
          'select-candidate',
          '--mode',
          'workflow_run',
          '--run-id',
          '800',
          '--run-attempt',
          '1',
          '--candidate-sha',
          c0,
          '--ci-run-json',
          ciRunPath,
          '--ci-jobs-json',
          ciJobsPath,
          '--fail-on-ineligible',
          '--json',
        ],
        { cwd: nonGitDir, encoding: 'utf8' },
      );
      expect(nonGitRes.status).toBe(1);
      const nonGitJson = JSON.parse(nonGitRes.stdout);
      expect(nonGitJson.ok).toBe(false);
      expect(nonGitJson.reasonCode).toBe('commit_not_found');

      // Omitting --repo inside a valid git repo with origin/main resolves ancestry and passes.
      const validCwdRes = spawnSync(
        'node',
        [
          SCRIPT_PATH,
          'select-candidate',
          '--mode',
          'workflow_run',
          '--run-id',
          '800',
          '--run-attempt',
          '1',
          '--candidate-sha',
          c0,
          '--ci-run-json',
          ciRunPath,
          '--ci-jobs-json',
          ciJobsPath,
          '--json',
        ],
        { cwd: repo.dir, encoding: 'utf8' },
      );
      expect(validCwdRes.status).toBe(0);
      const validCwdJson = JSON.parse(validCwdRes.stdout);
      expect(validCwdJson.ok).toBe(true);
      expect(validCwdJson.candidateSha).toBe(c0);
    } finally {
      repo.cleanup();
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }
  });

  it('runs CLI select-candidate and plan end-to-end with compute-fingerprint JSON, GITHUB_OUTPUT, summary, and force_ota failure', async () => {
    const repo = initTempGitRepo();
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'outpost-dogfood-cli-'));
    let updatesServer: { url: string; close: () => Promise<void> } | null = null;
    try {
      const c0 = repo.commitFile('mobile/src/App.tsx', 'export const a = 1;\n', 'init');
      const c1 = repo.commitFile('mobile/src/App.tsx', 'export const a = 2;\n', 'js edit');

      // 1. CLI select-candidate with offline docs-only JSON -> exits 0 with candidate_ok=false, exits 1 with --fail-on-ineligible.
      const ciRunPath = path.join(tmpOut, 'ci-run.json');
      const ciJobsPath = path.join(tmpOut, 'ci-jobs.json');
      const candGhOut = path.join(tmpOut, 'cand-gh-out.txt');
      fs.writeFileSync(ciRunPath, JSON.stringify(makeCiRun({ id: 500, head_sha: c1 })), 'utf8');
      fs.writeFileSync(ciJobsPath, JSON.stringify({ jobs: makeDocsOnlyJobs() }), 'utf8');

      const docsCli = spawnSync(
        'node',
        [
          SCRIPT_PATH,
          'select-candidate',
          '--mode',
          'workflow_run',
          '--repo',
          repo.dir,
          '--main-ref',
          'main',
          '--run-id',
          '500',
          '--run-attempt',
          '1',
          '--candidate-sha',
          c1,
          '--ci-run-json',
          ciRunPath,
          '--ci-jobs-json',
          ciJobsPath,
          '--github-output',
          candGhOut,
          '--json',
        ],
        { encoding: 'utf8' },
      );
      expect(docsCli.status).toBe(0);
      const docsJson = JSON.parse(docsCli.stdout);
      expect(docsJson.ok).toBe(false);
      expect(docsJson.reasonCode).toBe('docs_only_ci_run');
      expect(fs.readFileSync(candGhOut, 'utf8')).toContain('candidate_ok=false\n');
      expect(fs.readFileSync(candGhOut, 'utf8')).toContain(
        'candidate_reason_code=docs_only_ci_run\n',
      );

      const docsStrictCli = spawnSync(
        'node',
        [
          SCRIPT_PATH,
          'select-candidate',
          '--mode',
          'workflow_run',
          '--run-id',
          '500',
          '--run-attempt',
          '1',
          '--ci-run-json',
          ciRunPath,
          '--ci-jobs-json',
          ciJobsPath,
          '--fail-on-ineligible',
        ],
        { encoding: 'utf8' },
      );
      expect(docsStrictCli.status).toBe(1);

      // 2. CLI plan against live stub updates server consuming compute-fingerprint.mjs --json shape.
      updatesServer = await startStubHttpServer((req, res) => {
        if (req.url === '/api/fingerprints') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ios: makeFingerprintRecord('ios', { nativeGitSha: c0, buildNumber: 40_000_500 }),
              android: makeFingerprintRecord('android', {
                nativeGitSha: c0,
                buildNumber: 40_000_400,
              }),
            }),
          );
          return;
        }
        if (req.url === '/api/delivery-state') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ios: makeDeliveryStateRecord('ios', { lastDeliveredGitSha: c0, deliverySequence: 7 }),
              android: makeDeliveryStateRecord('android', {
                lastDeliveredGitSha: c0,
                deliverySequence: 4,
              }),
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });

      const fpJsonPath = path.join(tmpOut, 'computed-fp.json');
      fs.writeFileSync(
        fpJsonPath,
        JSON.stringify({
          profile: 'dogfood',
          platforms: {
            ios: { hash: FP_IOS_1 },
            android: { hash: FP_ANDROID_1 },
          },
        }),
        'utf8',
      );
      const tokenPath = path.join(tmpOut, 'token.txt');
      fs.writeFileSync(tokenPath, 'cli-bearer-token\n', 'utf8');
      const planGhOut = path.join(tmpOut, 'plan-gh-out.txt');
      const planSummary = path.join(tmpOut, 'plan-summary.md');

      const { stdout: planStdout } = await execFileAsync(
        process.execPath,
        [
          SCRIPT_PATH,
          'plan',
          '--repo',
          repo.dir,
          '--candidate-sha',
          c1,
          '--fingerprints-json',
          fpJsonPath,
          '--updates-base-url',
          updatesServer.url,
          '--updates-token-file',
          tokenPath,
          '--allow-insecure-http',
          '--now',
          DAY_10_NOW,
          '--github-output',
          planGhOut,
          '--summary-file',
          planSummary,
          '--json',
        ],
        { encoding: 'utf8' },
      );
      const planJson = JSON.parse(planStdout);
      expect(planJson.otaPlatforms).toEqual(['ios', 'android']);
      expect(planJson.minBuildNumber).toBe(40_000_500);

      const ghOutText = fs.readFileSync(planGhOut, 'utf8');
      expect(ghOutText).toContain(`ota_created_at=${DAY_10_NOW}\n`);
      expect(ghOutText).toContain('should_deliver_any=true\n');
      expect(ghOutText).toContain('should_publish_ota=true\n');
      expect(ghOutText).toContain('ota_platforms=ios,android\n');
      expect(ghOutText).toContain('should_build_ios_native=false\n');
      expect(ghOutText).toContain('should_build_android_native=false\n');
      expect(ghOutText).toContain('min_build_number=40000500\n');
      expect(ghOutText).toContain('ios_next_publish_sequence=8\n');
      expect(ghOutText).toContain('android_next_publish_sequence=5\n');
      expect(fs.readFileSync(planSummary, 'utf8')).toContain('Mobile Dogfood Delivery Plan');

      // 3. CLI plan fails loudly with exit code 1 when --force-ota encounters mismatched fingerprint.
      const mismatchedFpPath = path.join(tmpOut, 'mismatched-fp.json');
      fs.writeFileSync(
        mismatchedFpPath,
        JSON.stringify({ ios: FP_IOS_2, android: FP_ANDROID_1 }),
        'utf8',
      );
      let badForceOtaErr: { code?: number; stderr?: string } | null = null;
      try {
        await execFileAsync(
          process.execPath,
          [
            SCRIPT_PATH,
            'plan',
            '--repo',
            repo.dir,
            '--candidate-sha',
            c1,
            '--fingerprints-json',
            mismatchedFpPath,
            '--updates-base-url',
            updatesServer.url,
            '--updates-token-file',
            tokenPath,
            '--allow-insecure-http',
            '--now',
            DAY_10_NOW,
            '--force-ota',
          ],
          { encoding: 'utf8' },
        );
      } catch (err) {
        badForceOtaErr = err as { code?: number; stderr?: string };
      }
      expect(badForceOtaErr?.code).toBe(1);
      expect(badForceOtaErr?.stderr).toContain('FORCE_OTA_FINGERPRINT_MISMATCH');
    } finally {
      if (updatesServer) {
        await updatesServer.close();
      }
      repo.cleanup();
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });
});
