#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { URL, pathToFileURL } from 'node:url';
import { TextDecoder } from 'node:util';

import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  getDeliveryStates,
  getFingerprints,
  normalizeServiceOrigin,
  parseRetryAfterMs,
} from './updates-client.mjs';

export const PLATFORMS = Object.freeze(['ios', 'android']);
export const FORCE_NATIVE_VALUES = Object.freeze(['none', 'ios', 'android', 'both']);
export const DEFAULT_RENEWAL_DAYS = 60;
export const MS_PER_DAY = 86_400_000;
export const DEFAULT_CI_WORKFLOW_PATH = '.github/workflows/ci.yml';
export const DEFAULT_CI_WORKFLOW_NAME = 'CI';
export const DEFAULT_REPO = 'tumbleweedlabs/outpost';
export const DEFAULT_BRANCH = 'main';
export const REQUIRED_GATE_CI_JOBS = Object.freeze(['plan', 'all-go', 'all-contract']);
export const REQUIRED_SUBSTANTIVE_CI_JOBS = Object.freeze([
  'build-binaries',
  'go-vet',
  'mobile-checks',
  'mobile-integration',
]);
export const NON_BLOCKING_CI_JOBS = Object.freeze([
  'report-main-flakes',
  'vps-edge-build',
  'vps-edge-promote',
]);

const HEX_SHA_40_RE = /^[0-9a-f]{40}$/i;
const MOBILE_UNIT_JOB_RE = /^mobile-unit(?: \(\d+\/\d+\))?$/;
const NON_BLOCKING_JOB_SET = new Set(NON_BLOCKING_CI_JOBS);
const FAILURE_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'startup_failure',
]);

export class PlannerError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'PlannerError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export function normalizeGitSha(sha) {
  if (typeof sha !== 'string') {
    return null;
  }
  const trimmed = sha.trim().toLowerCase();
  return HEX_SHA_40_RE.test(trimmed) ? trimmed : null;
}

function normalizePositiveInt(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  return null;
}

function normalizeWorkflowPath(rawPath) {
  if (typeof rawPath !== 'string') {
    return '';
  }
  return rawPath.trim().replace(/@.*$/, '');
}

function ciResult({ ok, reasonCode, reason, run, verifiedJobs = [] }) {
  return {
    ok,
    reasonCode,
    reason,
    runId: normalizePositiveInt(run?.id),
    runAttempt: normalizePositiveInt(run?.run_attempt),
    headSha: normalizeGitSha(run?.head_sha),
    workflowId: normalizePositiveInt(run?.workflow_id),
    workflowPath: typeof run?.path === 'string' && run.path.trim() !== '' ? run.path.trim() : null,
    verifiedJobs,
  };
}

/**
 * Verifies that a GitHub Actions workflow run represents a substantive
 * (non-docs) green `push`-to-`main` CI run on the exact expected repository,
 * workflow, commit SHA, and attempt.
 *
 * Non-blocking downstream/telemetry jobs (`report-main-flakes`,
 * `vps-edge-build`, `vps-edge-promote`) are explicitly ignored.
 */
export function verifySubstantiveCiRun({
  run,
  jobs,
  expectedRepo = DEFAULT_REPO,
  expectedWorkflowPath = DEFAULT_CI_WORKFLOW_PATH,
  expectedWorkflowName = DEFAULT_CI_WORKFLOW_NAME,
  expectedWorkflowId,
  expectedBranch = DEFAULT_BRANCH,
  expectedSha,
  expectedRunId,
  expectedRunAttempt,
} = {}) {
  if (!run || typeof run !== 'object') {
    return ciResult({
      ok: false,
      reasonCode: 'ci_run_not_found',
      reason: 'CI workflow run record is missing.',
      run: null,
    });
  }

  const normExpectedRepo = String(expectedRepo).trim().toLowerCase();
  const repoFullName =
    typeof run.repository?.full_name === 'string'
      ? run.repository.full_name.trim().toLowerCase()
      : '';
  const headRepoFullName =
    typeof run.head_repository?.full_name === 'string'
      ? run.head_repository.full_name.trim().toLowerCase()
      : '';

  if (repoFullName !== normExpectedRepo) {
    return ciResult({
      ok: false,
      reasonCode: 'invalid_repository',
      reason: `CI run repository "${run.repository?.full_name ?? ''}" does not match expected "${expectedRepo}".`,
      run,
    });
  }
  if (
    run.head_repository !== undefined &&
    run.head_repository !== null &&
    headRepoFullName !== normExpectedRepo
  ) {
    return ciResult({
      ok: false,
      reasonCode: 'invalid_repository',
      reason: `CI run head_repository "${run.head_repository?.full_name ?? ''}" does not match expected "${expectedRepo}".`,
      run,
    });
  }

  const runPath = normalizeWorkflowPath(run.path);
  const normExpectedWorkflowPath = normalizeWorkflowPath(expectedWorkflowPath);
  if (runPath !== normExpectedWorkflowPath) {
    return ciResult({
      ok: false,
      reasonCode: 'invalid_workflow',
      reason: `CI run workflow path "${typeof run.path === 'string' ? run.path.trim() : ''}" does not match expected "${expectedWorkflowPath}".`,
      run,
    });
  }
  if (expectedWorkflowName !== undefined && run.name !== expectedWorkflowName) {
    return ciResult({
      ok: false,
      reasonCode: 'invalid_workflow',
      reason: `CI run workflow name "${String(run.name ?? '')}" does not match expected "${expectedWorkflowName}".`,
      run,
    });
  }
  if (expectedWorkflowId !== undefined && run.workflow_id !== expectedWorkflowId) {
    return ciResult({
      ok: false,
      reasonCode: 'invalid_workflow',
      reason: `CI run workflow_id "${String(run.workflow_id ?? '')}" does not match expected "${String(expectedWorkflowId)}".`,
      run,
    });
  }

  if (run.event !== 'push') {
    return ciResult({
      ok: false,
      reasonCode: 'invalid_event',
      reason: `CI run event "${String(run.event ?? '')}" must be "push".`,
      run,
    });
  }

  if (run.head_branch !== expectedBranch) {
    return ciResult({
      ok: false,
      reasonCode: 'invalid_branch',
      reason: `CI run head_branch "${String(run.head_branch ?? '')}" must be "${expectedBranch}".`,
      run,
    });
  }

  const runId = normalizePositiveInt(run.id);
  if (runId === null) {
    return ciResult({
      ok: false,
      reasonCode: 'run_id_mismatch',
      reason: `CI run id "${String(run.id)}" is not a valid positive integer.`,
      run,
    });
  }
  if (expectedRunId !== undefined && runId !== expectedRunId) {
    return ciResult({
      ok: false,
      reasonCode: 'run_id_mismatch',
      reason: `CI run id ${runId} does not match expected ${String(expectedRunId)}.`,
      run,
    });
  }

  const runAttempt = normalizePositiveInt(run.run_attempt);
  if (runAttempt === null) {
    return ciResult({
      ok: false,
      reasonCode: 'run_attempt_mismatch',
      reason: `CI run attempt "${String(run.run_attempt)}" is not a valid positive integer.`,
      run,
    });
  }
  if (expectedRunAttempt !== undefined && runAttempt !== expectedRunAttempt) {
    return ciResult({
      ok: false,
      reasonCode: 'run_attempt_mismatch',
      reason: `CI run attempt ${runAttempt} does not match expected ${String(expectedRunAttempt)}.`,
      run,
    });
  }

  const headSha = normalizeGitSha(run.head_sha);
  if (!headSha) {
    return ciResult({
      ok: false,
      reasonCode: 'sha_mismatch',
      reason: `CI run head_sha "${String(run.head_sha ?? '')}" is not a valid 40-char Git SHA.`,
      run,
    });
  }
  if (expectedSha !== undefined) {
    const normExpectedSha = normalizeGitSha(expectedSha);
    if (!normExpectedSha || headSha !== normExpectedSha) {
      return ciResult({
        ok: false,
        reasonCode: 'sha_mismatch',
        reason: `CI run head_sha "${headSha}" does not match expected "${String(expectedSha)}".`,
        run,
      });
    }
  }

  if (!Array.isArray(jobs) || jobs.length === 0) {
    return ciResult({
      ok: false,
      reasonCode: 'missing_required_jobs',
      reason: 'CI run job list is empty.',
      run,
    });
  }

  const jobsByName = new Map();
  const mobileUnitJobs = [];
  for (const job of jobs) {
    if (!job || typeof job !== 'object' || typeof job.name !== 'string') {
      continue;
    }
    if (job.run_attempt !== undefined && job.run_attempt !== runAttempt) {
      return ciResult({
        ok: false,
        reasonCode: 'attempt_jobs_mismatch',
        reason: `CI job "${job.name}" belongs to attempt ${String(job.run_attempt)}, expected attempt ${runAttempt}.`,
        run,
      });
    }
    jobsByName.set(job.name, job);
    if (MOBILE_UNIT_JOB_RE.test(job.name)) {
      mobileUnitJobs.push(job);
    }
  }

  const verifiedJobs = [];

  // 1. Verify required gate jobs (plan, all-go, all-contract).
  for (const gateName of REQUIRED_GATE_CI_JOBS) {
    const job = jobsByName.get(gateName);
    if (!job) {
      return ciResult({
        ok: false,
        reasonCode: 'missing_required_jobs',
        reason: `Required CI gate job "${gateName}" is missing from run ${runId} attempt ${runAttempt}.`,
        run,
      });
    }
    if (job.status !== 'completed') {
      return ciResult({
        ok: false,
        reasonCode: 'ci_run_incomplete',
        reason: `Required CI gate job "${gateName}" is not completed (status="${String(job.status)}").`,
        run,
      });
    }
    if (job.conclusion !== 'success') {
      return ciResult({
        ok: false,
        reasonCode: 'ci_gates_failed',
        reason: `Required CI gate job "${gateName}" did not succeed (conclusion="${String(job.conclusion)}").`,
        run,
      });
    }
    verifiedJobs.push(gateName);
  }

  // 2. Verify substantive (non-docs) jobs actually ran and succeeded.
  const skippedSubstantive = [];
  const incompleteSubstantive = [];
  const failedSubstantive = [];
  const missingSubstantive = [];

  for (const jobName of REQUIRED_SUBSTANTIVE_CI_JOBS) {
    const job = jobsByName.get(jobName);
    if (!job) {
      missingSubstantive.push(jobName);
      continue;
    }
    if (job.status !== 'completed') {
      incompleteSubstantive.push(jobName);
      continue;
    }
    if (job.conclusion === 'skipped') {
      skippedSubstantive.push(jobName);
      continue;
    }
    if (job.conclusion !== 'success') {
      failedSubstantive.push(`${jobName}(${String(job.conclusion)})`);
      continue;
    }
    verifiedJobs.push(jobName);
  }

  if (mobileUnitJobs.length === 0) {
    missingSubstantive.push('mobile-unit');
  } else {
    for (const job of mobileUnitJobs) {
      if (job.status !== 'completed') {
        incompleteSubstantive.push(job.name);
      } else if (job.conclusion === 'skipped') {
        skippedSubstantive.push(job.name);
      } else if (job.conclusion !== 'success') {
        failedSubstantive.push(`${job.name}(${String(job.conclusion)})`);
      } else {
        verifiedJobs.push(job.name);
      }
    }
  }

  if (incompleteSubstantive.length > 0) {
    return ciResult({
      ok: false,
      reasonCode: 'ci_run_incomplete',
      reason: `Substantive CI job(s) not completed: ${incompleteSubstantive.join(', ')}.`,
      run,
    });
  }
  if (failedSubstantive.length > 0) {
    return ciResult({
      ok: false,
      reasonCode: 'ci_gates_failed',
      reason: `Substantive CI job(s) failed: ${failedSubstantive.join(', ')}.`,
      run,
    });
  }
  if (skippedSubstantive.length > 0) {
    return ciResult({
      ok: false,
      reasonCode: 'docs_only_ci_run',
      reason: `CI run ${runId} skipped substantive job(s) (${skippedSubstantive.join(', ')}) and cannot prove code verification.`,
      run,
    });
  }
  if (missingSubstantive.length > 0) {
    return ciResult({
      ok: false,
      reasonCode: 'missing_required_jobs',
      reason: `Required substantive CI job(s) missing: ${missingSubstantive.join(', ')}.`,
      run,
    });
  }

  // 3. Defense-in-depth: reject if any non-ignored CI job failed or cancelled.
  const unexpectedFailures = [];
  for (const job of jobs) {
    if (!job || typeof job.name !== 'string' || NON_BLOCKING_JOB_SET.has(job.name)) {
      continue;
    }
    if (FAILURE_CONCLUSIONS.has(job.conclusion)) {
      unexpectedFailures.push(`${job.name}(${String(job.conclusion)})`);
    }
  }
  if (unexpectedFailures.length > 0) {
    return ciResult({
      ok: false,
      reasonCode: 'ci_gates_failed',
      reason: `Blocking CI job(s) failed: ${unexpectedFailures.join(', ')}.`,
      run,
    });
  }

  return ciResult({
    ok: true,
    reasonCode: 'substantive_ci_passed',
    reason: `Substantive push-to-${expectedBranch} CI run ${runId} (attempt ${runAttempt}) passed required gates for ${headSha.slice(0, 7)}.`,
    run,
    verifiedJobs,
  });
}

const VALID_CANDIDATE_MODES = new Set(['workflow_run', 'candidate_sha', 'latest_main']);

function candidateResult({
  ok,
  mode,
  reasonCode,
  reason,
  candidateSha = null,
  runId = null,
  runAttempt = null,
  verification = null,
  skippedCommits = [],
}) {
  const normSha = candidateSha ? normalizeGitSha(candidateSha) : null;
  return {
    ok,
    mode,
    reasonCode,
    reason,
    candidateSha: normSha,
    shortSha: normSha ? normSha.slice(0, 7) : null,
    runId,
    runAttempt,
    verification,
    skippedCommits,
  };
}

function compareRunsNewestFirst(a, b) {
  const idA = normalizePositiveInt(a?.id) ?? 0;
  const idB = normalizePositiveInt(b?.id) ?? 0;
  if (idA !== idB) {
    return idB - idA;
  }
  const attA = normalizePositiveInt(a?.run_attempt) ?? 0;
  const attB = normalizePositiveInt(b?.run_attempt) ?? 0;
  return attB - attA;
}

async function verifyShaViaCiRuns({
  sha,
  ci,
  expectedRepo,
  expectedWorkflowPath,
  expectedWorkflowName,
  expectedWorkflowId,
  expectedBranch,
}) {
  const runs = await ci.listWorkflowRunsForSha(sha);
  if (!Array.isArray(runs) || runs.length === 0) {
    return {
      ok: false,
      reasonCode: 'ci_run_not_found',
      reason: `No CI workflow runs found for commit ${sha.slice(0, 7)}.`,
      verification: null,
    };
  }

  const sortedRuns = [...runs].sort(compareRunsNewestFirst);
  let newestFailure = null;
  for (const run of sortedRuns) {
    const runId = normalizePositiveInt(run?.id);
    const runAttempt = normalizePositiveInt(run?.run_attempt);
    let jobs = [];
    if (runId !== null && runAttempt !== null) {
      jobs = await ci.listRunAttemptJobs(runId, runAttempt);
    }
    const verification = verifySubstantiveCiRun({
      run,
      jobs,
      expectedRepo,
      expectedWorkflowPath,
      expectedWorkflowName,
      expectedWorkflowId,
      expectedBranch,
      expectedSha: sha,
    });
    if (verification.ok) {
      return {
        ok: true,
        reasonCode: verification.reasonCode,
        reason: verification.reason,
        verification,
      };
    }
    if (newestFailure === null) {
      newestFailure = verification;
    }
  }

  return {
    ok: false,
    reasonCode: newestFailure ? newestFailure.reasonCode : 'ci_run_not_found',
    reason: newestFailure
      ? newestFailure.reason
      : `No substantive green CI run found for commit ${sha.slice(0, 7)}.`,
    verification: newestFailure,
  };
}

function verifyOnMainAncestry(git, mainRef, sha) {
  if (!git || !mainRef) {
    return { ok: true };
  }
  const mainHead = git.resolveCommit(mainRef);
  if (!mainHead) {
    return {
      ok: false,
      reasonCode: 'commit_not_found',
      reason: `Unable to resolve main reference "${mainRef}".`,
    };
  }
  if (!git.commitExists(sha)) {
    return {
      ok: false,
      reasonCode: 'not_on_main_branch',
      reason: `Commit ${sha.slice(0, 7)} is not present on "${mainRef}".`,
    };
  }
  if (!git.isAncestor(sha, mainHead)) {
    return {
      ok: false,
      reasonCode: 'not_on_main_branch',
      reason: `Commit ${sha.slice(0, 7)} is not an ancestor of "${mainRef}" (${mainHead.slice(0, 7)}).`,
    };
  }
  return { ok: true };
}

/**
 * Selects and verifies a substantive green `main` candidate commit for
 * `workflow_run`, explicit `candidate_sha`, or `latest_main` (`schedule` /
 * `workflow_dispatch` without explicit SHA).
 */
export async function selectVerifiedCandidate({
  mode,
  ci,
  git,
  mainRef = 'origin/main',
  candidateSha,
  runId,
  runAttempt,
  expectedRepo = DEFAULT_REPO,
  expectedWorkflowPath = DEFAULT_CI_WORKFLOW_PATH,
  expectedWorkflowName = DEFAULT_CI_WORKFLOW_NAME,
  expectedWorkflowId,
  expectedBranch = DEFAULT_BRANCH,
  maxLookback = 30,
} = {}) {
  if (!VALID_CANDIDATE_MODES.has(mode)) {
    throw new PlannerError(
      'INVALID_INPUT',
      `Invalid candidate selection mode "${String(mode)}". Expected "workflow_run", "candidate_sha", or "latest_main".`,
    );
  }
  if (!ci || typeof ci !== 'object') {
    throw new PlannerError('INVALID_INPUT', 'ci adapter is required for selectVerifiedCandidate.');
  }

  if (mode === 'workflow_run') {
    const normRunId = normalizePositiveInt(runId);
    if (normRunId === null) {
      throw new PlannerError(
        'INVALID_INPUT',
        'runId must be a positive integer for mode="workflow_run".',
      );
    }
    const run = await ci.getWorkflowRun(normRunId);
    if (!run) {
      return candidateResult({
        ok: false,
        mode,
        reasonCode: 'ci_run_not_found',
        reason: `CI workflow run ${normRunId} was not found.`,
      });
    }
    const effectiveAttempt =
      normalizePositiveInt(runAttempt) ?? normalizePositiveInt(run.run_attempt);
    const jobs =
      effectiveAttempt !== null ? await ci.listRunAttemptJobs(normRunId, effectiveAttempt) : [];
    const verification = verifySubstantiveCiRun({
      run,
      jobs,
      expectedRepo,
      expectedWorkflowPath,
      expectedWorkflowName,
      expectedWorkflowId,
      expectedBranch,
      expectedSha: candidateSha,
      expectedRunId: normRunId,
      expectedRunAttempt: runAttempt,
    });
    if (!verification.ok) {
      return candidateResult({
        ok: false,
        mode,
        reasonCode: verification.reasonCode,
        reason: verification.reason,
        candidateSha: verification.headSha,
        runId: verification.runId,
        runAttempt: verification.runAttempt,
        verification,
      });
    }
    const ancestry = verifyOnMainAncestry(git, mainRef, verification.headSha);
    if (!ancestry.ok) {
      return candidateResult({
        ok: false,
        mode,
        reasonCode: ancestry.reasonCode,
        reason: ancestry.reason,
        candidateSha: verification.headSha,
        runId: verification.runId,
        runAttempt: verification.runAttempt,
        verification,
      });
    }
    return candidateResult({
      ok: true,
      mode,
      reasonCode: verification.reasonCode,
      reason: verification.reason,
      candidateSha: verification.headSha,
      runId: verification.runId,
      runAttempt: verification.runAttempt,
      verification,
    });
  }

  if (mode === 'candidate_sha') {
    if (typeof candidateSha !== 'string' || candidateSha.trim() === '') {
      throw new PlannerError('INVALID_INPUT', 'candidateSha is required for mode="candidate_sha".');
    }
    const resolved = git ? git.resolveCommit(candidateSha.trim()) : normalizeGitSha(candidateSha);
    const normSha = normalizeGitSha(resolved ?? candidateSha);
    if (!normSha) {
      return candidateResult({
        ok: false,
        mode,
        reasonCode: 'commit_not_found',
        reason: `Unable to resolve candidate commit "${candidateSha}".`,
      });
    }
    const ancestry = verifyOnMainAncestry(git, mainRef, normSha);
    if (!ancestry.ok) {
      return candidateResult({
        ok: false,
        mode,
        reasonCode: ancestry.reasonCode,
        reason: ancestry.reason,
        candidateSha: normSha,
      });
    }
    const check = await verifyShaViaCiRuns({
      sha: normSha,
      ci,
      expectedRepo,
      expectedWorkflowPath,
      expectedWorkflowName,
      expectedWorkflowId,
      expectedBranch,
    });
    return candidateResult({
      ok: check.ok,
      mode,
      reasonCode: check.reasonCode,
      reason: check.reason,
      candidateSha: normSha,
      runId: check.verification?.runId ?? null,
      runAttempt: check.verification?.runAttempt ?? null,
      verification: check.verification,
    });
  }

  // mode === 'latest_main'
  if (!git || typeof git !== 'object') {
    throw new PlannerError('INVALID_INPUT', 'git adapter is required for mode="latest_main".');
  }
  const limit = normalizePositiveInt(maxLookback) ?? 30;
  const commits = git.listFirstParentCommits(mainRef, limit);
  if (!Array.isArray(commits) || commits.length === 0) {
    return candidateResult({
      ok: false,
      mode,
      reasonCode: 'commit_not_found',
      reason: `No commits found on "${mainRef}".`,
    });
  }

  const skippedCommits = [];
  for (const rawSha of commits) {
    const sha = normalizeGitSha(rawSha);
    if (!sha) {
      continue;
    }
    const check = await verifyShaViaCiRuns({
      sha,
      ci,
      expectedRepo,
      expectedWorkflowPath,
      expectedWorkflowName,
      expectedWorkflowId,
      expectedBranch,
    });
    if (check.ok) {
      return candidateResult({
        ok: true,
        mode,
        reasonCode: check.reasonCode,
        reason: check.reason,
        candidateSha: sha,
        runId: check.verification?.runId ?? null,
        runAttempt: check.verification?.runAttempt ?? null,
        verification: check.verification,
        skippedCommits,
      });
    }
    skippedCommits.push({
      sha,
      reasonCode: check.reasonCode,
      reason: check.reason,
    });
  }

  return candidateResult({
    ok: false,
    mode,
    reasonCode: 'no_verified_main_commit',
    reason: `No substantive green CI run found across the latest ${commits.length} commit(s) on "${mainRef}".`,
    skippedCommits,
  });
}

export const DEFAULT_MOBILE_PACKAGES = Object.freeze([
  'packages/api-client/',
  'packages/design-tokens/',
  'packages/mail-composer-core/',
  'packages/notes-editor-core/',
  'packages/swipe-math/',
  'packages/tasks-quick-add/',
]);

const EXACT_MOBILE_ROOT_PATHS = new Set(['.node-version']);
const VALID_FORCE_NATIVE_SET = new Set(FORCE_NATIVE_VALUES);

function addSafePackagePrefix(targetSet, rawRel) {
  if (typeof rawRel !== 'string') {
    return;
  }
  const normalized = rawRel
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!normalized || !normalized.startsWith('packages/')) {
    return;
  }
  const parts = normalized.split('/');
  if (
    parts.length < 2 ||
    parts.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    return;
  }
  targetSet.add(`packages/${parts[1]}/`);
}

export function discoverMobilePackagePrefixes(packageJsonText, tsconfigJsonText) {
  const prefixes = new Set(DEFAULT_MOBILE_PACKAGES);

  if (typeof packageJsonText === 'string' && packageJsonText.trim() !== '') {
    try {
      const pkg = JSON.parse(packageJsonText);
      if (pkg && typeof pkg === 'object') {
        for (const section of ['dependencies', 'optionalDependencies', 'devDependencies']) {
          const deps = pkg[section];
          if (!deps || typeof deps !== 'object') {
            continue;
          }
          for (const value of Object.values(deps)) {
            if (typeof value === 'string' && value.startsWith('file:../packages/')) {
              addSafePackagePrefix(prefixes, value.slice('file:../'.length));
            }
          }
        }
      }
    } catch {
      // Ignore malformed package.json and retain defaults.
    }
  }

  if (typeof tsconfigJsonText === 'string' && tsconfigJsonText.trim() !== '') {
    try {
      const tsconfig = JSON.parse(tsconfigJsonText);
      const paths = tsconfig?.compilerOptions?.paths;
      if (paths && typeof paths === 'object') {
        for (const targets of Object.values(paths)) {
          if (!Array.isArray(targets)) {
            continue;
          }
          for (const target of targets) {
            if (typeof target === 'string' && target.startsWith('../packages/')) {
              addSafePackagePrefix(prefixes, target.slice('../'.length));
            }
          }
        }
      }
    } catch {
      // Ignore malformed tsconfig.json and retain defaults.
    }
  }

  return [...prefixes].sort();
}

export function isMobileRelevantPath(filePath, mobilePackagePrefixes = DEFAULT_MOBILE_PACKAGES) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    return false;
  }
  if (EXACT_MOBILE_ROOT_PATHS.has(filePath)) {
    return true;
  }
  if (filePath.startsWith('mobile/')) {
    return true;
  }
  for (const prefix of mobilePackagePrefixes) {
    if (filePath.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function parseTimestampMs(raw, label) {
  if (raw instanceof Date) {
    const ms = raw.getTime();
    if (!Number.isFinite(ms)) {
      throw new PlannerError('INVALID_INPUT', `Invalid ${label}: Date is invalid.`);
    }
    return ms;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw new PlannerError('INVALID_INPUT', `Invalid ${label}: number is not finite.`);
    }
    return raw;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const ms = Date.parse(raw.trim());
    if (!Number.isFinite(ms)) {
      throw new PlannerError(
        'INVALID_INPUT',
        `Invalid ${label}: "${raw}" is not a valid timestamp.`,
      );
    }
    return ms;
  }
  throw new PlannerError('INVALID_INPUT', `${label} is required.`);
}

function normalizeNonNegativeInt(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  return 0;
}

function planSinglePlatform({
  platform,
  candidateSha,
  computedFingerprint,
  fingerprintRecord,
  deliveryStateRecord,
  git,
  mobilePackagePrefixes,
  nowMs,
  renewalWindowDays,
  forceNative,
  forceOta,
}) {
  const shortCandidate = candidateSha.slice(0, 7);
  const platformForcedNative = forceNative === 'both' || forceNative === platform;
  if (platformForcedNative && forceOta) {
    throw new PlannerError(
      'CONFLICTING_FORCE_OPTIONS',
      `Cannot combine force_native="${forceNative}" and force_ota=true for platform "${platform}".`,
      { platform, forceNative, forceOta },
    );
  }

  const registeredFingerprint =
    typeof fingerprintRecord?.fingerprint === 'string' &&
    fingerprintRecord.fingerprint.trim() !== ''
      ? fingerprintRecord.fingerprint.trim()
      : null;
  const hasFingerprint = registeredFingerprint !== null;
  const fingerprintMatches = hasFingerprint && registeredFingerprint === computedFingerprint;

  if (forceOta && !hasFingerprint) {
    throw new PlannerError(
      'FORCE_OTA_MISSING_FINGERPRINT',
      `force_ota is forbidden for "${platform}": no native fingerprint is registered yet (computed ${computedFingerprint}).`,
      { platform, computedFingerprint },
    );
  }
  if (forceOta && !fingerprintMatches) {
    throw new PlannerError(
      'FORCE_OTA_FINGERPRINT_MISMATCH',
      `force_ota is forbidden for "${platform}": computed fingerprint "${computedFingerprint}" does not match registered native fingerprint "${registeredFingerprint}".`,
      { platform, computedFingerprint, registeredFingerprint },
    );
  }

  const nativeGitSha = normalizeGitSha(fingerprintRecord?.nativeGitSha);
  const nativeUploadedAt =
    typeof fingerprintRecord?.uploadedAt === 'string' && fingerprintRecord.uploadedAt.trim() !== ''
      ? fingerprintRecord.uploadedAt.trim()
      : null;
  const lastDeliveredGitSha = normalizeGitSha(deliveryStateRecord?.lastDeliveredGitSha);
  const lastDeliveredKind =
    deliveryStateRecord?.lastDeliveredKind === 'ota' ||
    deliveryStateRecord?.lastDeliveredKind === 'native'
      ? deliveryStateRecord.lastDeliveredKind
      : null;

  const minBuildNumber = Math.max(
    normalizeNonNegativeInt(fingerprintRecord?.buildNumber),
    normalizeNonNegativeInt(deliveryStateRecord?.buildNumber),
  );
  // Both POST /api/publish and PUT /api/fingerprints/{platform} atomically advance
  // delivery-state/{platform}.deliverySequence monotonically alongside their own
  // commit (internal/updates/doc.go), so deliverySequence + 1 is always strictly
  // greater than lastPublishSequence.
  const nextPublishSequence = normalizeNonNegativeInt(deliveryStateRecord?.deliverySequence) + 1;
  const nextNativeSequence = normalizeNonNegativeInt(fingerprintRecord?.nativeSequence) + 1;

  // Evaluate 60-day renewal window using injectable clock.
  const renewalWindowMs = renewalWindowDays * MS_PER_DAY;
  let nativeAgeMs = null;
  let nativeAgeDays = null;
  let renewalDue = false;
  let renewalInvalidTimestamp = false;
  if (hasFingerprint) {
    const uploadedAtMs = nativeUploadedAt !== null ? Date.parse(nativeUploadedAt) : Number.NaN;
    if (!Number.isFinite(uploadedAtMs)) {
      renewalDue = true;
      renewalInvalidTimestamp = true;
    } else {
      nativeAgeMs = nowMs - uploadedAtMs;
      nativeAgeDays = Math.floor(Math.max(0, nativeAgeMs) / MS_PER_DAY);
      renewalDue = nativeAgeMs >= renewalWindowMs;
    }
  }

  const buildResult = ({ action, reasonCode, reason, ancestryRelation, matchedPaths = [] }) => ({
    platform,
    action,
    reasonCode,
    reason,
    computedFingerprint,
    registeredFingerprint,
    fingerprintMatches,
    lastDeliveredGitSha,
    lastDeliveredKind,
    nativeGitSha,
    nativeUploadedAt,
    nativeAgeMs,
    nativeAgeDays,
    renewalDue,
    ancestryRelation,
    matchedPaths,
    minBuildNumber,
    nextPublishSequence,
    nextNativeSequence,
  });

  // Check git ancestry against lastDeliveredGitSha.
  let ancestryRelation = 'none';
  if (lastDeliveredGitSha !== null) {
    if (lastDeliveredGitSha === candidateSha) {
      ancestryRelation = 'same';
    } else if (!git.commitExists(lastDeliveredGitSha)) {
      ancestryRelation = 'missing_base';
    } else if (git.isAncestor(lastDeliveredGitSha, candidateSha)) {
      ancestryRelation = 'forward';
    } else if (git.isAncestor(candidateSha, lastDeliveredGitSha)) {
      return buildResult({
        action: 'skip',
        reasonCode: 'stale_ancestor',
        reason: `Candidate ${shortCandidate} is a strict ancestor of ${platform} lastDeliveredGitSha ${lastDeliveredGitSha.slice(0, 7)}; refusing regression.`,
        ancestryRelation: 'stale',
      });
    } else {
      throw new PlannerError(
        'DIVERGED_HISTORY',
        `Diverged history for "${platform}": lastDeliveredGitSha ${lastDeliveredGitSha.slice(0, 7)} and candidate ${shortCandidate} share no linear ancestry.`,
        { platform, lastDeliveredGitSha, candidateSha },
      );
    }
  }

  // Also ensure candidate never regresses strictly behind registered nativeGitSha.
  if (nativeGitSha !== null && nativeGitSha !== candidateSha && git.commitExists(nativeGitSha)) {
    if (!git.isAncestor(nativeGitSha, candidateSha)) {
      if (git.isAncestor(candidateSha, nativeGitSha)) {
        return buildResult({
          action: 'skip',
          reasonCode: 'stale_native_ancestor',
          reason: `Candidate ${shortCandidate} is a strict ancestor of ${platform} registered nativeGitSha ${nativeGitSha.slice(0, 7)}; refusing regression.`,
          ancestryRelation: 'stale',
        });
      }
      throw new PlannerError(
        'DIVERGED_HISTORY',
        `Diverged history for "${platform}": registered nativeGitSha ${nativeGitSha.slice(0, 7)} and candidate ${shortCandidate} share no linear ancestry.`,
        { platform, nativeGitSha, candidateSha },
      );
    }
  }

  // Evaluate cumulative changed paths when advancing forward from lastDeliveredGitSha.
  let matchedPaths = [];
  let diffFailed = false;
  if (ancestryRelation === 'forward' && lastDeliveredGitSha !== null) {
    const diff = git.diffNameOnly(lastDeliveredGitSha, candidateSha);
    if (!diff || !diff.ok) {
      diffFailed = true;
    } else {
      matchedPaths = [
        ...new Set(diff.paths.filter((p) => isMobileRelevantPath(p, mobilePackagePrefixes))),
      ].sort();
    }
  }

  if (platformForcedNative) {
    return buildResult({
      action: 'native',
      reasonCode: 'forced_native',
      reason: `Forced native build requested for ${platform} (force_native=${forceNative}).`,
      ancestryRelation,
      matchedPaths,
    });
  }

  if (forceOta) {
    return buildResult({
      action: 'ota',
      reasonCode: 'forced_ota',
      reason: `Forced OTA publish requested for ${platform} with verified matching fingerprint ${computedFingerprint}.`,
      ancestryRelation,
      matchedPaths,
    });
  }

  if (!hasFingerprint) {
    return buildResult({
      action: 'native',
      reasonCode: 'bootstrap_no_fingerprint',
      reason: `No registered native fingerprint for ${platform}; building initial native binary.`,
      ancestryRelation,
      matchedPaths,
    });
  }

  if (renewalDue) {
    if (renewalInvalidTimestamp) {
      return buildResult({
        action: 'native',
        reasonCode: 'fail_closed_invalid_uploaded_at',
        reason: `Registered ${platform} native uploadedAt timestamp "${String(nativeUploadedAt)}" is invalid; failing closed to native renewal.`,
        ancestryRelation,
        matchedPaths,
      });
    }
    return buildResult({
      action: 'native',
      reasonCode: 'renewal_60d_expired',
      reason: `Registered ${platform} native binary is ${nativeAgeDays} day(s) old (>= ${renewalWindowDays}-day renewal window); cutting fresh native build.`,
      ancestryRelation,
      matchedPaths,
    });
  }

  if (!fingerprintMatches) {
    return buildResult({
      action: 'native',
      reasonCode: 'fingerprint_changed',
      reason: `${platform} native fingerprint changed (${registeredFingerprint} -> ${computedFingerprint}); cutting native build.`,
      ancestryRelation,
      matchedPaths,
    });
  }

  if (ancestryRelation === 'none') {
    return buildResult({
      action: 'ota',
      reasonCode: 'fail_closed_missing_delivery_state',
      reason: `Missing ${platform} delivery-state record while native fingerprint matches; failing closed to OTA delivery.`,
      ancestryRelation,
      matchedPaths,
    });
  }

  if (ancestryRelation === 'missing_base') {
    return buildResult({
      action: 'ota',
      reasonCode: 'fail_closed_missing_base',
      reason: `${platform} lastDeliveredGitSha ${lastDeliveredGitSha?.slice(0, 7) ?? ''} not found locally; failing closed to OTA delivery.`,
      ancestryRelation,
      matchedPaths,
    });
  }

  if (diffFailed) {
    return buildResult({
      action: 'ota',
      reasonCode: 'fail_closed_diff_error',
      reason: `git diff failed between ${lastDeliveredGitSha?.slice(0, 7) ?? ''} and ${shortCandidate} for ${platform}; failing closed to OTA delivery.`,
      ancestryRelation,
      matchedPaths,
    });
  }

  if (ancestryRelation === 'same') {
    return buildResult({
      action: 'skip',
      reasonCode: 'already_delivered',
      reason: `${platform} is already at candidate ${shortCandidate} with matching fingerprint and valid renewal window.`,
      ancestryRelation,
      matchedPaths,
    });
  }

  if (matchedPaths.length > 0) {
    return buildResult({
      action: 'ota',
      reasonCode: 'ota_relevant_changes',
      reason: `${platform} has ${matchedPaths.length} cumulative mobile/shared-package change(s) since ${lastDeliveredGitSha?.slice(0, 7) ?? ''} with matching fingerprint; publishing OTA.`,
      ancestryRelation,
      matchedPaths,
    });
  }

  return buildResult({
    action: 'skip',
    reasonCode: 'no_relevant_changes',
    reason: `No mobile or shared-package changes for ${platform} since ${lastDeliveredGitSha?.slice(0, 7) ?? ''}.`,
    ancestryRelation,
    matchedPaths,
  });
}

function computeOtaCreatedAt(nowMs, fingerprints, deliveryState) {
  let latestStoredMs = Number.NEGATIVE_INFINITY;
  for (const platform of PLATFORMS) {
    const uploadedRaw = fingerprints?.[platform]?.uploadedAt;
    if (typeof uploadedRaw === 'string' && uploadedRaw.trim() !== '') {
      const parsed = Date.parse(uploadedRaw.trim());
      if (Number.isFinite(parsed) && parsed > latestStoredMs) {
        latestStoredMs = parsed;
      }
    }
    const updatedRaw = deliveryState?.[platform]?.updatedAt;
    if (typeof updatedRaw === 'string' && updatedRaw.trim() !== '') {
      const parsed = Date.parse(updatedRaw.trim());
      if (Number.isFinite(parsed) && parsed > latestStoredMs) {
        latestStoredMs = parsed;
      }
    }
  }
  const effectiveMs = Number.isFinite(latestStoredMs)
    ? Math.max(nowMs, latestStoredMs + 1000)
    : nowMs;
  return new Date(effectiveMs).toISOString();
}

/**
 * Pure per-platform mobile dogfood delivery planner.
 */
export function planMobileDogfood({
  candidateSha,
  computedFingerprints,
  fingerprints = {},
  deliveryState = {},
  git,
  now,
  renewalDays = DEFAULT_RENEWAL_DAYS,
  forceNative = 'none',
  forceOta = false,
} = {}) {
  const normSha = normalizeGitSha(candidateSha);
  if (!normSha) {
    throw new PlannerError(
      'INVALID_INPUT',
      `Invalid candidateSha "${String(candidateSha)}": expected a 40-char Git SHA.`,
    );
  }
  if (!git || typeof git !== 'object') {
    throw new PlannerError('INVALID_INPUT', 'git adapter is required for planMobileDogfood.');
  }
  if (!computedFingerprints || typeof computedFingerprints !== 'object') {
    throw new PlannerError('INVALID_INPUT', 'computedFingerprints ({ ios, android }) is required.');
  }
  for (const platform of PLATFORMS) {
    if (
      typeof computedFingerprints[platform] !== 'string' ||
      computedFingerprints[platform].trim() === ''
    ) {
      throw new PlannerError(
        'INVALID_INPUT',
        `computedFingerprints.${platform} must be a non-empty fingerprint string.`,
      );
    }
  }
  if (!VALID_FORCE_NATIVE_SET.has(forceNative)) {
    throw new PlannerError(
      'INVALID_INPUT',
      `Invalid forceNative "${String(forceNative)}": expected "none", "ios", "android", or "both".`,
    );
  }
  if (typeof forceOta !== 'boolean') {
    throw new PlannerError(
      'INVALID_INPUT',
      `Invalid forceOta "${String(forceOta)}": expected boolean.`,
    );
  }
  if (forceOta && forceNative !== 'none') {
    throw new PlannerError(
      'CONFLICTING_FORCE_OPTIONS',
      `Cannot combine force_native="${forceNative}" with force_ota=true.`,
      { forceNative, forceOta },
    );
  }
  if (typeof renewalDays !== 'number' || !Number.isFinite(renewalDays) || renewalDays <= 0) {
    throw new PlannerError(
      'INVALID_INPUT',
      `Invalid renewalDays "${String(renewalDays)}": expected positive number.`,
    );
  }

  const nowMs = parseTimestampMs(now, 'now');
  const pkgJson = git.readFileAtCommit(normSha, 'mobile/package.json');
  const tsconfigJson = git.readFileAtCommit(normSha, 'mobile/tsconfig.json');
  const mobilePackagePrefixes = discoverMobilePackagePrefixes(pkgJson, tsconfigJson);

  const ios = planSinglePlatform({
    platform: 'ios',
    candidateSha: normSha,
    computedFingerprint: computedFingerprints.ios.trim(),
    fingerprintRecord: fingerprints?.ios ?? null,
    deliveryStateRecord: deliveryState?.ios ?? null,
    git,
    mobilePackagePrefixes,
    nowMs,
    renewalWindowDays: renewalDays,
    forceNative,
    forceOta,
  });

  const android = planSinglePlatform({
    platform: 'android',
    candidateSha: normSha,
    computedFingerprint: computedFingerprints.android.trim(),
    fingerprintRecord: fingerprints?.android ?? null,
    deliveryStateRecord: deliveryState?.android ?? null,
    git,
    mobilePackagePrefixes,
    nowMs,
    renewalWindowDays: renewalDays,
    forceNative,
    forceOta,
  });

  const platformPlans = [ios, android];
  const otaPlatforms = platformPlans.filter((p) => p.action === 'ota').map((p) => p.platform);
  const nativePlatforms = platformPlans.filter((p) => p.action === 'native').map((p) => p.platform);
  const skippedPlatforms = platformPlans.filter((p) => p.action === 'skip').map((p) => p.platform);
  const otaCreatedAt = computeOtaCreatedAt(nowMs, fingerprints, deliveryState);

  return {
    candidateSha: normSha,
    shortSha: normSha.slice(0, 7),
    evaluatedAt: new Date(nowMs).toISOString(),
    otaCreatedAt,
    renewalWindowDays: renewalDays,
    forceNative,
    forceOta,
    shouldDeliverAny: otaPlatforms.length > 0 || nativePlatforms.length > 0,
    otaPlatforms,
    nativePlatforms,
    skippedPlatforms,
    minBuildNumber: Math.max(ios.minBuildNumber, android.minBuildNumber),
    platforms: { ios, android },
  };
}

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

function sanitizeSingleLine(value) {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function runGitSync(repoDir, args, { binary = false } = {}) {
  const result = spawnSync('git', ['-C', repoDir, ...args], {
    encoding: binary ? undefined : 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) {
    return {
      status: 1,
      stdout: binary ? new Uint8Array(0) : '',
      stderr: result.error.message,
    };
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? (binary ? new Uint8Array(0) : ''),
    stderr:
      typeof result.stderr === 'string' ? result.stderr : (result.stderr?.toString('utf8') ?? ''),
  };
}

export function createGitAdapter(repoDir = '.') {
  const resolvedDir = path.resolve(repoDir);
  return {
    resolveCommit(ref) {
      if (typeof ref !== 'string' || ref.trim() === '') {
        return null;
      }
      const res = runGitSync(resolvedDir, [
        'rev-parse',
        '--verify',
        '--quiet',
        `${ref.trim()}^{commit}`,
      ]);
      if (res.status !== 0) {
        return null;
      }
      return normalizeGitSha(String(res.stdout).trim());
    },
    commitExists(sha) {
      const norm = normalizeGitSha(sha);
      if (!norm) {
        return false;
      }
      const res = runGitSync(resolvedDir, ['cat-file', '-t', norm]);
      return res.status === 0 && String(res.stdout).trim() === 'commit';
    },
    isAncestor(ancestorSha, descendantSha) {
      const normAnc = normalizeGitSha(ancestorSha);
      const normDesc = normalizeGitSha(descendantSha);
      if (!normAnc || !normDesc) {
        return false;
      }
      const res = runGitSync(resolvedDir, ['merge-base', '--is-ancestor', normAnc, normDesc]);
      return res.status === 0;
    },
    listFirstParentCommits(ref, limit = 30) {
      if (typeof ref !== 'string' || ref.trim() === '') {
        return [];
      }
      const safeLimit = normalizePositiveInt(limit) ?? 30;
      const res = runGitSync(resolvedDir, [
        'rev-list',
        '--first-parent',
        `-n`,
        String(safeLimit),
        ref.trim(),
      ]);
      if (res.status !== 0) {
        return [];
      }
      return String(res.stdout)
        .split(/\r?\n/)
        .map((line) => normalizeGitSha(line))
        .filter((sha) => sha !== null);
    },
    diffNameOnly(baseSha, headSha) {
      const normBase = normalizeGitSha(baseSha);
      const normHead = normalizeGitSha(headSha);
      if (!normBase || !normHead) {
        return { ok: false, error: 'Invalid git SHA for diff.' };
      }
      const res = runGitSync(
        resolvedDir,
        [
          'diff',
          '--name-only',
          '--no-renames',
          '--no-ext-diff',
          '--ignore-submodules=none',
          '-z',
          normBase,
          normHead,
          '--',
        ],
        { binary: true },
      );
      if (res.status !== 0) {
        return {
          ok: false,
          error: sanitizeSingleLine(res.stderr) || `git diff exited with status ${res.status}`,
        };
      }
      const buf = res.stdout instanceof Uint8Array ? res.stdout : new Uint8Array(0);
      const paths = [];
      let start = 0;
      for (let i = 0; i <= buf.length; i += 1) {
        if (i === buf.length || buf[i] === 0) {
          if (i > start) {
            try {
              paths.push(UTF8_FATAL_DECODER.decode(buf.subarray(start, i)));
            } catch {
              return { ok: false, error: 'Non-UTF-8 path encountered in git diff output.' };
            }
          }
          start = i + 1;
        }
      }
      return { ok: true, paths };
    },
    readFileAtCommit(sha, filePath) {
      const norm = normalizeGitSha(sha);
      if (!norm || typeof filePath !== 'string' || filePath.trim() === '') {
        return null;
      }
      const res = runGitSync(resolvedDir, ['show', `${norm}:${filePath}`]);
      if (res.status !== 0) {
        return null;
      }
      return String(res.stdout);
    },
  };
}

function parseNextLinkHeader(linkHeader, expectedOrigin) {
  if (typeof linkHeader !== 'string' || linkHeader.trim() === '') {
    return null;
  }
  const parts = linkHeader.split(',');
  for (const part of parts) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/i);
    if (!match) {
      continue;
    }
    try {
      const nextUrl = new URL(match[1]);
      if (nextUrl.origin !== expectedOrigin) {
        throw new Error(
          `Refusing cross-origin pagination link "${nextUrl.origin}" (expected "${expectedOrigin}").`,
        );
      }
      return nextUrl.toString();
    } catch (err) {
      throw new PlannerError(
        'INVALID_INPUT',
        `Invalid pagination Link header: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return null;
}

async function defaultSleep(ms) {
  await new Promise((resolve) => globalThis.setTimeout(resolve, ms));
}

function isRetryableGitHubStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function buildTimeoutSignal(timeoutMs, callerSignal) {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new PlannerError(
      'INVALID_INPUT',
      `Invalid timeoutMs "${String(timeoutMs)}": expected a positive finite number.`,
    );
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
}

export function createGitHubCiAdapter({
  repo = DEFAULT_REPO,
  token = '',
  apiBaseUrl = 'https://api.github.com',
  workflowPath = DEFAULT_CI_WORKFLOW_PATH,
  branch = DEFAULT_BRANCH,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  signal,
  maxAttempts = 4,
  baseDelayMs = 500,
  maxDelayMs = 15_000,
  sleep = defaultSleep,
  nowMs = () => Date.now(),
  warn = (msg) => console.error(msg),
} = {}) {
  const trimmedRepo = String(repo).trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmedRepo)) {
    throw new PlannerError(
      'INVALID_INPUT',
      `Invalid GitHub repo "${repo}": expected "owner/repo".`,
    );
  }
  const parsedBase = new URL(apiBaseUrl);
  const baseOrigin = parsedBase.origin;
  const basePathPrefix = parsedBase.pathname.replace(/\/+$/, '');
  const workflowFile = path.posix.basename(workflowPath);

  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'outpost-mobile-dogfood-planner',
    ...(token && String(token).trim() !== ''
      ? { Authorization: `Bearer ${String(token).trim()}` }
      : {}),
  };

  function computeRetryDelayMs(attempt, retryAfterHeader) {
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader, nowMs(), maxDelayMs);
    if (retryAfterMs !== null) {
      return retryAfterMs;
    }
    return Math.min(baseDelayMs * 2 ** Math.max(0, attempt - 1), maxDelayMs);
  }

  async function fetchJson(url, { allow404 = false } = {}) {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let response;
      let bodyText = '';
      try {
        response = await fetchImpl(url, {
          method: 'GET',
          headers,
          signal: buildTimeoutSignal(timeoutMs, signal),
        });
        bodyText = await response.text();
      } catch (err) {
        if (signal?.aborted || attempt >= maxAttempts) {
          throw new Error(
            `GitHub API GET ${url} failed after ${attempt} attempt(s): ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          );
        }
        const delayMs = computeRetryDelayMs(attempt, null);
        warn(
          `plan-mobile-dogfood: GitHub API GET ${url} network error on attempt ${attempt}/${maxAttempts} (${err instanceof Error ? err.message : String(err)}); retrying in ${delayMs}ms.`,
        );
        await sleep(delayMs);
        continue;
      }

      if (allow404 && response.status === 404) {
        return { data: null, link: null };
      }
      if (!response.ok) {
        if (isRetryableGitHubStatus(response.status) && attempt < maxAttempts) {
          const retryAfter = response.headers?.get?.('retry-after') ?? null;
          const delayMs = computeRetryDelayMs(attempt, retryAfter);
          warn(
            `plan-mobile-dogfood: GitHub API GET ${url} returned HTTP ${response.status} on attempt ${attempt}/${maxAttempts}; retrying in ${delayMs}ms.`,
          );
          await sleep(delayMs);
          continue;
        }
        throw new Error(
          `GitHub API GET ${url} failed with HTTP ${response.status}: ${sanitizeSingleLine(bodyText)}`,
        );
      }
      let data;
      try {
        data = JSON.parse(bodyText);
      } catch (err) {
        throw new Error(
          `GitHub API GET ${url} returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return { data, link: response.headers?.get?.('link') ?? null };
    }

    throw new Error(`GitHub API GET ${url} exhausted retries unexpectedly`);
  }

  return {
    async getWorkflowRun(runId) {
      const url = `${baseOrigin}${basePathPrefix}/repos/${trimmedRepo}/actions/runs/${runId}`;
      const { data } = await fetchJson(url, { allow404: true });
      return data;
    },
    async listRunAttemptJobs(runId, runAttempt) {
      let nextUrl = `${baseOrigin}${basePathPrefix}/repos/${trimmedRepo}/actions/runs/${runId}/attempts/${runAttempt}/jobs?per_page=100`;
      const allJobs = [];
      for (let page = 0; page < 20 && nextUrl; page += 1) {
        const { data, link } = await fetchJson(nextUrl);
        if (Array.isArray(data?.jobs)) {
          allJobs.push(...data.jobs);
        }
        nextUrl = parseNextLinkHeader(link, baseOrigin);
      }
      return allJobs;
    },
    async listWorkflowRunsForSha(sha) {
      const normSha = normalizeGitSha(sha);
      if (!normSha) {
        return [];
      }
      let nextUrl = `${baseOrigin}${basePathPrefix}/repos/${trimmedRepo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?branch=${encodeURIComponent(branch)}&event=push&head_sha=${normSha}&per_page=20`;
      const allRuns = [];
      for (let page = 0; page < 10 && nextUrl; page += 1) {
        const { data, link } = await fetchJson(nextUrl);
        if (Array.isArray(data?.workflow_runs)) {
          allRuns.push(...data.workflow_runs);
        }
        nextUrl = parseNextLinkHeader(link, baseOrigin);
      }
      return allRuns;
    },
  };
}

export function createUpdatesStateAdapter({
  baseUrl,
  token,
  allowInsecureHttp = false,
  fetchImpl = globalThis.fetch,
  timeoutMs,
  signal,
  maxAttempts,
  baseDelayMs,
  maxDelayMs,
  sleep,
  nowMs,
  warn,
} = {}) {
  let origin;
  try {
    origin = normalizeServiceOrigin(baseUrl, allowInsecureHttp);
  } catch (err) {
    throw new PlannerError('INVALID_INPUT', err instanceof Error ? err.message : String(err));
  }
  if (typeof token !== 'string' || token.trim() === '') {
    throw new PlannerError('INVALID_INPUT', 'Updates Bearer token is required.');
  }
  const clientOpts = {
    baseUrl: origin,
    token: token.trim(),
    allowInsecureHttp,
    fetchImpl,
    timeoutMs,
    signal,
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    sleep,
    nowMs,
    warn,
  };

  async function ensureRecordMap(promise, endpoint) {
    const parsed = await promise;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Updates API GET ${endpoint} returned invalid JSON: expected JSON object`);
    }
    return parsed;
  }

  return {
    getFingerprints() {
      return ensureRecordMap(getFingerprints(clientOpts), '/api/fingerprints');
    },
    getDeliveryStates() {
      return ensureRecordMap(getDeliveryStates(clientOpts), '/api/delivery-state');
    },
  };
}

export function formatCandidateGitHubOutputs(result) {
  const pairs = [
    ['candidate_ok', result.ok ? 'true' : 'false'],
    ['candidate_mode', result.mode],
    ['candidate_reason_code', result.reasonCode],
    ['candidate_reason', sanitizeSingleLine(result.reason)],
    ['candidate_sha', result.candidateSha ?? ''],
    ['short_sha', result.shortSha ?? ''],
    ['ci_run_id', result.runId !== null ? String(result.runId) : ''],
    ['ci_run_attempt', result.runAttempt !== null ? String(result.runAttempt) : ''],
  ];
  return `${pairs.map(([k, v]) => `${k}=${v}`).join('\n')}\n`;
}

export function formatCandidateMarkdownSummary(result) {
  const lines = [
    '### Mobile Dogfood Candidate Selection',
    '',
    `- **Eligible:** \`${result.ok ? 'true' : 'false'}\` (\`${result.reasonCode}\`)`,
    `- **Mode:** \`${result.mode}\``,
    `- **Reason:** ${sanitizeSingleLine(result.reason)}`,
    `- **Candidate SHA:** ${result.candidateSha ? `\`${result.candidateSha}\`` : '(none)'}`,
  ];
  if (result.runId !== null) {
    lines.push(
      `- **Verified CI Run:** \`${result.runId}\` (attempt \`${result.runAttempt ?? ''}\`)`,
    );
  }
  if (Array.isArray(result.skippedCommits) && result.skippedCommits.length > 0) {
    lines.push('- **Skipped newer commits:**');
    for (const skipped of result.skippedCommits) {
      lines.push(
        `  - \`${skipped.sha.slice(0, 7)}\`: \`${skipped.reasonCode}\` — ${sanitizeSingleLine(skipped.reason)}`,
      );
    }
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

export function formatPlanGitHubOutputs(plan) {
  const { ios, android } = plan.platforms;
  const pairs = [
    ['candidate_sha', plan.candidateSha],
    ['short_sha', plan.shortSha],
    ['evaluated_at', plan.evaluatedAt],
    ['ota_created_at', plan.otaCreatedAt],
    ['should_deliver_any', plan.shouldDeliverAny ? 'true' : 'false'],
    ['should_publish_ota', plan.otaPlatforms.length > 0 ? 'true' : 'false'],
    ['ota_platforms', plan.otaPlatforms.join(',')],
    ['native_platforms', plan.nativePlatforms.join(',')],
    ['should_build_ios_native', ios.action === 'native' ? 'true' : 'false'],
    ['should_build_android_native', android.action === 'native' ? 'true' : 'false'],
    ['min_build_number', String(plan.minBuildNumber)],
    ['ios_action', ios.action],
    ['ios_reason_code', ios.reasonCode],
    ['ios_reason', sanitizeSingleLine(ios.reason)],
    ['ios_fingerprint', ios.computedFingerprint],
    ['ios_renewal_due', ios.renewalDue ? 'true' : 'false'],
    ['ios_min_build_number', String(ios.minBuildNumber)],
    ['ios_next_publish_sequence', String(ios.nextPublishSequence)],
    ['ios_next_native_sequence', String(ios.nextNativeSequence)],
    ['android_action', android.action],
    ['android_reason_code', android.reasonCode],
    ['android_reason', sanitizeSingleLine(android.reason)],
    ['android_fingerprint', android.computedFingerprint],
    ['android_renewal_due', android.renewalDue ? 'true' : 'false'],
    ['android_min_build_number', String(android.minBuildNumber)],
    ['android_next_publish_sequence', String(android.nextPublishSequence)],
    ['android_next_native_sequence', String(android.nextNativeSequence)],
  ];
  return `${pairs.map(([k, v]) => `${k}=${v}`).join('\n')}\n`;
}

export function formatPlanMarkdownSummary(plan) {
  const lines = [
    '### Mobile Dogfood Delivery Plan',
    '',
    `- **Candidate:** \`${plan.candidateSha}\` (\`${plan.shortSha}\`)`,
    `- **Evaluated At:** \`${plan.evaluatedAt}\` (renewal window: ${plan.renewalWindowDays} days)`,
    `- **OTA Created At:** \`${plan.otaCreatedAt}\``,
    `- **Force Flags:** \`force_native=${plan.forceNative}\`, \`force_ota=${plan.forceOta}\``,
    `- **Min Build Number Floor:** \`${plan.minBuildNumber}\``,
    '',
    '| Platform | Action | Reason | Fingerprint | Renewal Due | Next Publish Seq | Next Native Seq |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const platform of PLATFORMS) {
    const p = plan.platforms[platform];
    lines.push(
      `| \`${platform}\` | \`${p.action}\` | \`${p.reasonCode}\` (${sanitizeSingleLine(p.reason)}) | \`${p.computedFingerprint.slice(0, 12)}\` | \`${p.renewalDue}\` | \`${p.nextPublishSequence}\` | \`${p.nextNativeSequence}\` |`,
    );
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function readJsonFile(filePath, label) {
  const raw = fs.readFileSync(filePath, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new PlannerError(
      'INVALID_INPUT',
      `Invalid JSON in ${label} "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function parseComputedFingerprintsJson(doc) {
  if (!doc || typeof doc !== 'object') {
    throw new PlannerError('INVALID_INPUT', 'Fingerprints JSON must be an object.');
  }
  const ios =
    typeof doc?.platforms?.ios?.hash === 'string'
      ? doc.platforms.ios.hash
      : typeof doc.ios === 'string'
        ? doc.ios
        : '';
  const android =
    typeof doc?.platforms?.android?.hash === 'string'
      ? doc.platforms.android.hash
      : typeof doc.android === 'string'
        ? doc.android
        : '';
  if (!ios.trim() || !android.trim()) {
    throw new PlannerError(
      'INVALID_INPUT',
      'Fingerprints JSON must include non-empty ios and android hashes (either { platforms: { ios: { hash }, android: { hash } } } or { ios, android }).',
    );
  }
  return { ios: ios.trim(), android: android.trim() };
}

function parseBooleanArg(raw, flag) {
  const norm = String(raw).trim().toLowerCase();
  if (norm === 'true' || norm === '1') return true;
  if (norm === 'false' || norm === '0' || norm === '') return false;
  throw new PlannerError('INVALID_INPUT', `Invalid boolean value "${raw}" for ${flag}.`);
}

function parsePositiveIntArg(raw, flag) {
  if (!/^[1-9][0-9]*$/.test(String(raw).trim())) {
    throw new PlannerError('INVALID_INPUT', `Invalid positive integer "${raw}" for ${flag}.`);
  }
  const value = Number(String(raw).trim());
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new PlannerError('INVALID_INPUT', `Out-of-range integer "${raw}" for ${flag}.`);
  }
  return value;
}

function usage() {
  return [
    'Usage: node mobile/scripts/plan-mobile-dogfood.mjs <command> [options]',
    '',
    'Commands:',
    '  select-candidate   Verify substantive push-to-main CI gates and select candidate SHA.',
    '  plan               Evaluate per-platform cumulative diff, fingerprints, and 60-day renewal.',
    '',
    'select-candidate options:',
    '  --mode <workflow_run|candidate_sha|latest_main>  Candidate selection mode (required).',
    '  --repo <dir>                   Git repository path (default: .).',
    '  --github-repo <owner/repo>     Expected GitHub repo (default: tumbleweedlabs/outpost).',
    '  --main-ref <ref>               Main branch ref for ancestry checks (default: origin/main).',
    '  --candidate-sha <sha>          Candidate commit SHA (or expected SHA on workflow_run).',
    '  --run-id <int>                 Upstream CI run ID (required for workflow_run).',
    '  --run-attempt <int>            Upstream CI run attempt.',
    '  --workflow-path <path>         Expected CI workflow path (default: .github/workflows/ci.yml).',
    '  --workflow-name <name>         Expected CI workflow name (default: CI).',
    '  --workflow-id <int>            Optional expected CI workflow numeric ID.',
    '  --expected-branch <branch>     Expected branch name (default: main).',
    '  --max-lookback <int>           Max first-parent commits to scan for latest_main (default: 30).',
    '  --github-token-file <path>     File with GitHub token (or GH_TOKEN / GITHUB_TOKEN).',
    '  --github-api-url <url>         GitHub API base URL (default: https://api.github.com).',
    '  --ci-run-json <file>           Offline CI run JSON fixture (testing/debug).',
    '  --ci-jobs-json <file>          Offline CI jobs JSON fixture (testing/debug).',
    '  --fail-on-ineligible           Exit 1 if candidate selection is not eligible.',
    '',
    'plan options:',
    '  --repo <dir>                   Git repository path (default: .).',
    '  --candidate-sha <sha>          Candidate commit SHA (default: HEAD).',
    '  --fingerprints-json <file>     JSON from compute-fingerprint.mjs --json (or {ios, android}).',
    '  --ios-fingerprint <hash>       Computed iOS fingerprint hash.',
    '  --android-fingerprint <hash>   Computed Android fingerprint hash.',
    '  --server-fingerprints-json <f> Offline GET /api/fingerprints JSON.',
    '  --delivery-state-json <file>   Offline GET /api/delivery-state JSON.',
    '  --updates-base-url <url>       Updates server origin (or OUTPOST_UPDATES_BASE_URL).',
    '  --updates-token-file <path>    Updates Bearer token file (or OUTPOST_UPDATES_PUBLISH_TOKEN).',
    '  --allow-insecure-http          Allow http:// updates URL (local tests only).',
    '  --force-native <mode>          none | ios | android | both (default: none).',
    '  --force-ota[=true|false]       Force compatible OTA publish (default: false).',
    '  --renewal-days <int>           Native renewal threshold in days (default: 60).',
    '  --now <iso-timestamp>          Override evaluation clock (ISO-8601).',
    '',
    'Common output options:',
    '  --github-output <file>         Append key=value lines for GitHub Actions.',
    '  --summary-file <file>          Append Markdown summary.',
    '  --json                         Print machine-readable JSON to stdout.',
    '  -h, --help                     Show this help text.',
  ].join('\n');
}

function parseCliArgs(argv) {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    return { help: true };
  }
  const command = argv[0];
  if (command !== 'select-candidate' && command !== 'plan') {
    throw new PlannerError('INVALID_INPUT', `Unknown command "${command}".`);
  }

  const opts = {
    help: false,
    command,
    json: false,
    failOnIneligible: false,
    allowInsecureHttp: false,
    forceOta: false,
  };

  const valueFlags = new Map([
    ['--mode', 'mode'],
    ['--repo', 'repo'],
    ['--github-repo', 'githubRepo'],
    ['--main-ref', 'mainRef'],
    ['--candidate-sha', 'candidateSha'],
    ['--run-id', 'runId'],
    ['--run-attempt', 'runAttempt'],
    ['--workflow-path', 'workflowPath'],
    ['--workflow-name', 'workflowName'],
    ['--workflow-id', 'workflowId'],
    ['--expected-branch', 'expectedBranch'],
    ['--max-lookback', 'maxLookback'],
    ['--github-token-file', 'githubTokenFile'],
    ['--github-api-url', 'githubApiUrl'],
    ['--ci-run-json', 'ciRunJson'],
    ['--ci-jobs-json', 'ciJobsJson'],
    ['--fingerprints-json', 'fingerprintsJson'],
    ['--ios-fingerprint', 'iosFingerprint'],
    ['--android-fingerprint', 'androidFingerprint'],
    ['--server-fingerprints-json', 'serverFingerprintsJson'],
    ['--delivery-state-json', 'deliveryStateJson'],
    ['--updates-base-url', 'updatesBaseUrl'],
    ['--updates-token-file', 'updatesTokenFile'],
    ['--force-native', 'forceNative'],
    ['--renewal-days', 'renewalDays'],
    ['--now', 'now'],
    ['--github-output', 'githubOutput'],
    ['--summary-file', 'summaryFile'],
  ]);

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '--json') {
      opts.json = true;
      continue;
    }
    if (arg === '--fail-on-ineligible') {
      opts.failOnIneligible = true;
      continue;
    }
    if (arg === '--allow-insecure-http') {
      opts.allowInsecureHttp = true;
      continue;
    }
    if (arg === '--force-ota') {
      opts.forceOta = true;
      continue;
    }
    if (arg.startsWith('--force-ota=')) {
      opts.forceOta = parseBooleanArg(arg.slice('--force-ota='.length), '--force-ota');
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const key = valueFlags.get(flag);
    if (!key) {
      throw new PlannerError('INVALID_INPUT', `Unknown argument: ${arg}`);
    }
    let value;
    if (eqIdx >= 0) {
      value = arg.slice(eqIdx + 1);
    } else {
      if (i + 1 >= argv.length) {
        throw new PlannerError('INVALID_INPUT', `Missing value for ${flag}`);
      }
      value = argv[i + 1];
      i += 1;
    }
    opts[key] = value;
  }

  return opts;
}

function readOptionalToken(filePath, envValues) {
  if (filePath) {
    return fs.readFileSync(filePath, 'utf8').trim();
  }
  for (const val of envValues) {
    if (typeof val === 'string' && val.trim() !== '') {
      return val.trim();
    }
  }
  return '';
}

function appendFileIfSet(filePath, content) {
  if (filePath) {
    fs.appendFileSync(filePath, content, 'utf8');
  }
}

async function runCli(argv) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  if (opts.command === 'select-candidate') {
    const git = createGitAdapter(opts.repo ?? '.');
    let ci;
    if (opts.ciRunJson) {
      const runDoc = readJsonFile(opts.ciRunJson, '--ci-run-json');
      const jobsDoc = opts.ciJobsJson
        ? readJsonFile(opts.ciJobsJson, '--ci-jobs-json')
        : { jobs: [] };
      const jobsList = Array.isArray(jobsDoc)
        ? jobsDoc
        : Array.isArray(jobsDoc?.jobs)
          ? jobsDoc.jobs
          : [];
      ci = {
        async getWorkflowRun() {
          return runDoc ?? null;
        },
        async listRunAttemptJobs() {
          return jobsList;
        },
        async listWorkflowRunsForSha(sha) {
          return runDoc && normalizeGitSha(runDoc.head_sha) === sha ? [runDoc] : [];
        },
      };
    } else {
      const ghToken = readOptionalToken(opts.githubTokenFile, [
        process.env.GH_TOKEN,
        process.env.GITHUB_TOKEN,
      ]);
      ci = createGitHubCiAdapter({
        repo: opts.githubRepo ?? DEFAULT_REPO,
        token: ghToken,
        apiBaseUrl: opts.githubApiUrl ?? 'https://api.github.com',
        workflowPath: opts.workflowPath ?? DEFAULT_CI_WORKFLOW_PATH,
        branch: opts.expectedBranch ?? DEFAULT_BRANCH,
      });
    }

    const result = await selectVerifiedCandidate({
      mode: opts.mode,
      ci,
      git,
      mainRef: opts.mainRef ?? 'origin/main',
      candidateSha: opts.candidateSha,
      runId: opts.runId !== undefined ? parsePositiveIntArg(opts.runId, '--run-id') : undefined,
      runAttempt:
        opts.runAttempt !== undefined
          ? parsePositiveIntArg(opts.runAttempt, '--run-attempt')
          : undefined,
      expectedRepo: opts.githubRepo ?? DEFAULT_REPO,
      expectedWorkflowPath: opts.workflowPath ?? DEFAULT_CI_WORKFLOW_PATH,
      expectedWorkflowName: opts.workflowName ?? DEFAULT_CI_WORKFLOW_NAME,
      expectedWorkflowId:
        opts.workflowId !== undefined
          ? parsePositiveIntArg(opts.workflowId, '--workflow-id')
          : undefined,
      expectedBranch: opts.expectedBranch ?? DEFAULT_BRANCH,
      maxLookback:
        opts.maxLookback !== undefined
          ? parsePositiveIntArg(opts.maxLookback, '--max-lookback')
          : 30,
    });

    const ghOut = formatCandidateGitHubOutputs(result);
    appendFileIfSet(opts.githubOutput, ghOut);
    appendFileIfSet(opts.summaryFile, formatCandidateMarkdownSummary(result));
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(ghOut);
    }
    if (opts.failOnIneligible && !result.ok) {
      return 1;
    }
    return 0;
  }

  // command === 'plan'
  const git = createGitAdapter(opts.repo ?? '.');
  const candidateRef = opts.candidateSha ?? 'HEAD';
  const candidateSha = git.resolveCommit(candidateRef) ?? normalizeGitSha(candidateRef);
  if (!candidateSha) {
    throw new PlannerError(
      'INVALID_INPUT',
      `Unable to resolve candidate commit "${candidateRef}".`,
    );
  }
  if (opts.mainRef) {
    const mainHead = git.resolveCommit(opts.mainRef);
    if (!mainHead || !git.isAncestor(candidateSha, mainHead)) {
      throw new PlannerError(
        'INVALID_INPUT',
        `Candidate commit ${candidateSha.slice(0, 7)} is not an ancestor of "${opts.mainRef}".`,
      );
    }
  }

  let computedFingerprints;
  if (opts.fingerprintsJson) {
    computedFingerprints = parseComputedFingerprintsJson(
      readJsonFile(opts.fingerprintsJson, '--fingerprints-json'),
    );
  } else {
    computedFingerprints = {
      ios: opts.iosFingerprint ?? '',
      android: opts.androidFingerprint ?? '',
    };
  }

  let fingerprints;
  let deliveryState;
  if (opts.serverFingerprintsJson || opts.deliveryStateJson) {
    fingerprints = opts.serverFingerprintsJson
      ? readJsonFile(opts.serverFingerprintsJson, '--server-fingerprints-json')
      : {};
    deliveryState = opts.deliveryStateJson
      ? readJsonFile(opts.deliveryStateJson, '--delivery-state-json')
      : {};
  } else {
    const baseUrl = opts.updatesBaseUrl ?? process.env.OUTPOST_UPDATES_BASE_URL ?? '';
    const token = readOptionalToken(opts.updatesTokenFile, [
      process.env.OUTPOST_UPDATES_PUBLISH_TOKEN,
    ]);
    const updates = createUpdatesStateAdapter({
      baseUrl,
      token,
      allowInsecureHttp: opts.allowInsecureHttp,
    });
    [fingerprints, deliveryState] = await Promise.all([
      updates.getFingerprints(),
      updates.getDeliveryStates(),
    ]);
  }

  const plan = planMobileDogfood({
    candidateSha,
    computedFingerprints,
    fingerprints,
    deliveryState,
    git,
    now: opts.now ?? new Date().toISOString(),
    renewalDays:
      opts.renewalDays !== undefined
        ? parsePositiveIntArg(opts.renewalDays, '--renewal-days')
        : DEFAULT_RENEWAL_DAYS,
    forceNative: opts.forceNative ?? 'none',
    forceOta: opts.forceOta,
  });

  const ghOut = formatPlanGitHubOutputs(plan);
  appendFileIfSet(opts.githubOutput, ghOut);
  appendFileIfSet(opts.summaryFile, formatPlanMarkdownSummary(plan));
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  } else {
    process.stdout.write(ghOut);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) {
        process.exit(code);
      }
    })
    .catch((err) => {
      const prefix = err instanceof PlannerError ? `${err.code}: ` : '';
      console.error(
        `plan-mobile-dogfood: ${prefix}${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    });
}
