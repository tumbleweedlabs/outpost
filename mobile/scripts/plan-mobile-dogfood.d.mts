import type {
  DeliveryStateRecord,
  FingerprintRecord,
  PlatformRecordMap,
  RetryOptions,
} from './updates-client.mjs';

export type DogfoodPlatform = 'ios' | 'android';
export type ForceNativeMode = 'none' | 'ios' | 'android' | 'both';
export type PlatformDeliveryAction = 'ota' | 'native' | 'skip';
export type AncestryRelation = 'none' | 'same' | 'forward' | 'stale' | 'missing_base';

export type PlatformReasonCode =
  | 'forced_native'
  | 'forced_ota'
  | 'bootstrap_no_fingerprint'
  | 'renewal_60d_expired'
  | 'fail_closed_invalid_uploaded_at'
  | 'fingerprint_changed'
  | 'fail_closed_missing_delivery_state'
  | 'fail_closed_missing_base'
  | 'fail_closed_diff_error'
  | 'ota_relevant_changes'
  | 'already_delivered'
  | 'no_relevant_changes'
  | 'stale_ancestor'
  | 'stale_native_ancestor';

export type PlannerErrorCode =
  | 'INVALID_INPUT'
  | 'CONFLICTING_FORCE_OPTIONS'
  | 'FORCE_OTA_MISSING_FINGERPRINT'
  | 'FORCE_OTA_FINGERPRINT_MISMATCH'
  | 'DIVERGED_HISTORY';

export class PlannerError extends Error {
  readonly code: PlannerErrorCode;
  readonly details?: unknown;
  constructor(code: PlannerErrorCode, message: string, details?: unknown);
}

export const PLATFORMS: readonly DogfoodPlatform[];
export const FORCE_NATIVE_VALUES: readonly ForceNativeMode[];
export const DEFAULT_RENEWAL_DAYS: number;
export const MS_PER_DAY: number;
export const DEFAULT_CI_WORKFLOW_PATH: string;
export const DEFAULT_CI_WORKFLOW_NAME: string;
export const DEFAULT_REPO: string;
export const DEFAULT_BRANCH: string;
export const DEFAULT_MOBILE_PACKAGES: readonly string[];

export type CiVerificationReasonCode =
  | 'substantive_ci_passed'
  | 'docs_only_ci_run'
  | 'ci_gates_failed'
  | 'ci_run_incomplete'
  | 'invalid_repository'
  | 'invalid_workflow'
  | 'invalid_event'
  | 'invalid_branch'
  | 'sha_mismatch'
  | 'run_id_mismatch'
  | 'run_attempt_mismatch'
  | 'attempt_jobs_mismatch'
  | 'missing_required_jobs'
  | 'ci_run_not_found';

export interface WorkflowRunRecord {
  readonly id: number;
  readonly name?: string;
  readonly path?: string;
  readonly workflow_id?: number;
  readonly event: string;
  readonly head_branch: string | null;
  readonly head_sha: string;
  readonly run_attempt: number;
  readonly status: string;
  readonly conclusion: string | null;
  readonly repository?: {
    readonly full_name: string;
  };
  readonly head_repository?: {
    readonly full_name: string;
  } | null;
  readonly created_at?: string;
  readonly updated_at?: string;
}

export interface WorkflowJobRecord {
  readonly id?: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly run_attempt?: number;
}

export interface VerifySubstantiveCiRunOptions {
  readonly run: WorkflowRunRecord;
  readonly jobs: readonly WorkflowJobRecord[];
  readonly expectedRepo?: string;
  readonly expectedWorkflowPath?: string;
  readonly expectedWorkflowName?: string;
  readonly expectedWorkflowId?: number;
  readonly expectedBranch?: string;
  readonly expectedSha?: string;
  readonly expectedRunId?: number;
  readonly expectedRunAttempt?: number;
}

export interface VerifySubstantiveCiRunResult {
  readonly ok: boolean;
  readonly reasonCode: CiVerificationReasonCode;
  readonly reason: string;
  readonly runId: number | null;
  readonly runAttempt: number | null;
  readonly headSha: string | null;
  readonly workflowId: number | null;
  readonly workflowPath: string | null;
  readonly verifiedJobs: readonly string[];
}

export type CandidateSelectionMode = 'workflow_run' | 'candidate_sha' | 'latest_main';

export type CandidateSelectionReasonCode =
  | CiVerificationReasonCode
  | 'not_on_main_branch'
  | 'commit_not_found'
  | 'no_verified_main_commit';

export interface GitAdapter {
  readonly resolveCommit: (ref: string) => string | null;
  readonly commitExists: (sha: string) => boolean;
  readonly isAncestor: (ancestorSha: string, descendantSha: string) => boolean;
  readonly listFirstParentCommits: (ref: string, limit: number) => readonly string[];
  readonly diffNameOnly: (
    baseSha: string,
    headSha: string,
  ) =>
    | { readonly ok: true; readonly paths: readonly string[] }
    | { readonly ok: false; readonly error: string };
  readonly readFileAtCommit: (sha: string, filePath: string) => string | null;
}

export interface CiAdapter {
  readonly getWorkflowRun: (runId: number) => Promise<WorkflowRunRecord | null>;
  readonly listRunAttemptJobs: (
    runId: number,
    runAttempt: number,
  ) => Promise<readonly WorkflowJobRecord[]>;
  readonly listWorkflowRunsForSha: (sha: string) => Promise<readonly WorkflowRunRecord[]>;
}

export interface SkippedCandidateCommit {
  readonly sha: string;
  readonly reasonCode: CandidateSelectionReasonCode;
  readonly reason: string;
}

export interface SelectVerifiedCandidateOptions {
  readonly mode: CandidateSelectionMode;
  readonly ci: CiAdapter;
  readonly git?: GitAdapter;
  readonly mainRef?: string;
  readonly candidateSha?: string;
  readonly runId?: number;
  readonly runAttempt?: number;
  readonly expectedRepo?: string;
  readonly expectedWorkflowPath?: string;
  readonly expectedWorkflowName?: string;
  readonly expectedWorkflowId?: number;
  readonly expectedBranch?: string;
  readonly maxLookback?: number;
}

export interface SelectVerifiedCandidateResult {
  readonly ok: boolean;
  readonly mode: CandidateSelectionMode;
  readonly reasonCode: CandidateSelectionReasonCode;
  readonly reason: string;
  readonly candidateSha: string | null;
  readonly shortSha: string | null;
  readonly runId: number | null;
  readonly runAttempt: number | null;
  readonly verification: VerifySubstantiveCiRunResult | null;
  readonly skippedCommits: readonly SkippedCandidateCommit[];
}

export function verifySubstantiveCiRun(
  options: VerifySubstantiveCiRunOptions,
): VerifySubstantiveCiRunResult;

export interface ComputedPlatformFingerprints {
  readonly ios: string;
  readonly android: string;
}

export interface PlanMobileDogfoodOptions {
  readonly candidateSha: string;
  readonly computedFingerprints: ComputedPlatformFingerprints;
  readonly fingerprints?: PlatformRecordMap<FingerprintRecord> | null;
  readonly deliveryState?: PlatformRecordMap<DeliveryStateRecord> | null;
  readonly git: GitAdapter;
  readonly now: Date | string | number;
  readonly renewalDays?: number;
  readonly forceNative?: ForceNativeMode;
  readonly forceOta?: boolean;
}

export interface PlatformDeliveryPlan {
  readonly platform: DogfoodPlatform;
  readonly action: PlatformDeliveryAction;
  readonly reasonCode: PlatformReasonCode;
  readonly reason: string;
  readonly computedFingerprint: string;
  readonly registeredFingerprint: string | null;
  readonly fingerprintMatches: boolean;
  readonly lastDeliveredGitSha: string | null;
  readonly lastDeliveredKind: 'ota' | 'native' | null;
  readonly nativeGitSha: string | null;
  readonly nativeUploadedAt: string | null;
  readonly nativeAgeMs: number | null;
  readonly nativeAgeDays: number | null;
  readonly renewalDue: boolean;
  readonly ancestryRelation: AncestryRelation;
  readonly matchedPaths: readonly string[];
  readonly minBuildNumber: number;
  readonly nextPublishSequence: number;
  readonly nextNativeSequence: number;
}

export interface MobileDogfoodPlan {
  readonly candidateSha: string;
  readonly shortSha: string;
  readonly evaluatedAt: string;
  readonly otaCreatedAt: string;
  readonly renewalWindowDays: number;
  readonly forceNative: ForceNativeMode;
  readonly forceOta: boolean;
  readonly shouldDeliverAny: boolean;
  readonly otaPlatforms: readonly DogfoodPlatform[];
  readonly nativePlatforms: readonly DogfoodPlatform[];
  readonly skippedPlatforms: readonly DogfoodPlatform[];
  readonly minBuildNumber: number;
  readonly platforms: {
    readonly ios: PlatformDeliveryPlan;
    readonly android: PlatformDeliveryPlan;
  };
}

export function discoverMobilePackagePrefixes(
  packageJsonText: string | null | undefined,
  tsconfigJsonText?: string | null | undefined,
): readonly string[];

export function isMobileRelevantPath(
  filePath: string,
  mobilePackagePrefixes: readonly string[],
): boolean;

export interface UpdatesStateAdapter {
  readonly getFingerprints: () => Promise<PlatformRecordMap<FingerprintRecord>>;
  readonly getDeliveryStates: () => Promise<PlatformRecordMap<DeliveryStateRecord>>;
}

export function createGitAdapter(repoDir: string): GitAdapter;

export function createGitHubCiAdapter(
  options: RetryOptions & {
    readonly repo?: string;
    readonly token?: string;
    readonly apiBaseUrl?: string;
    readonly workflowPath?: string;
    readonly branch?: string;
  },
): CiAdapter;

export function createUpdatesStateAdapter(
  options: RetryOptions & {
    readonly baseUrl: string;
    readonly token: string;
    readonly allowInsecureHttp?: boolean;
  },
): UpdatesStateAdapter;

export function formatCandidateGitHubOutputs(result: SelectVerifiedCandidateResult): string;
export function formatCandidateMarkdownSummary(result: SelectVerifiedCandidateResult): string;
export function formatPlanGitHubOutputs(plan: MobileDogfoodPlan): string;
export function formatPlanMarkdownSummary(plan: MobileDogfoodPlan): string;

export function planMobileDogfood(options: PlanMobileDogfoodOptions): MobileDogfoodPlan;

export function selectVerifiedCandidate(
  options: SelectVerifiedCandidateOptions,
): Promise<SelectVerifiedCandidateResult>;
