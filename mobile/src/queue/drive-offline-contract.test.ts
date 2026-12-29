import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { newIdempotencyKey } from '@outpost/api-client';

import { MOBILE_CAPABILITIES } from '../auth/capabilities';
import { sha256HexBytes } from '../core/sha256';
import {
  createDurableDriveStagingStore,
  openCacheDatabase,
  openDurableDatabase,
  type DriveConflictSnapshot,
  type PendingChangeRecord,
} from '../storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../storage/node-sqlite-adapter';
import { joinStoragePath } from '../storage/paths';
import { createInstanceReachabilityTracker } from '../sync/reachability';
import type { SyncTimerHandle } from '../sync/types';
import {
  DRIVE_PENDING_ACTIONS,
  DRIVE_QUEUE_ERROR_CODES,
  LOCAL_DRIVE_FILE_ID_PREFIX,
  LOCAL_DRIVE_FOLDER_ID_PREFIX,
  canQueueOfflineDriveStructuralMutation,
  confirmDriveTrashRevokesShares,
  discoverCausalDriveDependencies,
  driveItemQueueKey,
  isHeldDriveTrashShareItem,
  listDependentDrivePendingChanges,
  registerDriveReplayRules,
  resolveDriveConflictKeepBoth,
  resolveDriveConflictKeepMine,
  resolveDriveConflictKeepServer,
  type CausalDependencyCandidate,
  type DriveFileCreatePayload,
  type DriveFileEditPayload,
  type DriveFolderCreatePayload,
  type DriveItemMovePayload,
  type DriveItemRenamePayload,
  type DriveItemTrashPayload,
  type DrivePendingAction,
} from './drive-replay-rules';
import { createPendingChangesEngine } from './engine';
import { createPendingChangesRegistry } from './registry';
import type { QueueClock } from './types';

// -----------------------------------------------------------------------------
// Declarative contract vector JSON schema types (Spec #1597)
// -----------------------------------------------------------------------------

const DEFAULT_NOW_ISO = '2026-12-01T12:00:00Z';
const DEFAULT_MAX_DRAIN_PASSES = 16;
const DEFAULT_FULL_CAPABILITIES: readonly string[] = [
  'drive_write_etag',
  MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS,
  'drive_content_sha256',
  'drive_device_attribution',
];

type VectorTier = 'core_replay' | 'tus_wire' | 'conflict_resolution' | 'mobile_capability_gate';

const KNOWN_TIERS: ReadonlySet<string> = new Set<VectorTier>([
  'core_replay',
  'tus_wire',
  'conflict_resolution',
  'mobile_capability_gate',
]);

export function classifyContractVectorTier(tier: string): VectorTier {
  if (!KNOWN_TIERS.has(tier)) {
    throw new Error(
      `Unknown offline Drive contract vector tier "${tier}" (adapters must fail on unknown tiers).`,
    );
  }
  return tier as VectorTier;
}

interface ContractVector {
  readonly metadata: {
    readonly id: string;
    readonly title: string;
    readonly description: string;
    readonly tier: string;
    readonly capabilities?: readonly string[];
    readonly upload_limits?: {
      readonly simple_upload_max_bytes?: number;
      readonly tus_chunk_size_bytes?: number;
    };
    readonly device_name?: string;
    readonly now?: string;
  };
  readonly initial_state: {
    readonly remote_items?: readonly InitialRemoteItem[];
    readonly staged_files?: readonly InitialStagedFile[];
    readonly pending_changes: readonly InitialPendingChange[];
  };
  readonly scripted_server: {
    readonly bindings?: Readonly<Record<string, string>>;
    readonly stubs: readonly ServerStub[];
    readonly job_transitions?: readonly JobTransition[];
    readonly observational_defaults?: {
      readonly drive_jobs?: readonly unknown[];
      readonly items?: readonly Record<string, unknown>[];
      readonly strict_unmatched_mutations?: boolean;
    };
  };
  readonly actions?: readonly VectorAction[];
  readonly expected: ExpectedOutcome;
}

interface InitialRemoteItem {
  readonly id: string;
  readonly parent_id?: string | null;
  readonly name: string;
  readonly kind: 'file' | 'folder';
  readonly size_bytes?: number;
  readonly path: string;
  readonly mime_type?: string;
  readonly write_etag?: string;
  readonly content_sha256?: string;
  readonly content_utf8?: string;
  readonly content_base64?: string;
  readonly modified_at?: string;
  readonly last_modified_device_name?: string;
  readonly last_modified_source?: string;
  readonly starred?: boolean;
  readonly hidden?: boolean;
  readonly tags?: readonly string[];
}

interface InitialStagedFile {
  readonly ref: string;
  readonly content_utf8?: string;
  readonly content_base64?: string;
  readonly content_sha256?: string;
  readonly mime_type?: string;
}

interface InitialPendingChange {
  readonly id: string;
  readonly op: 'create_folder' | 'create_file' | 'edit_file' | 'rename' | 'move' | 'trash';
  readonly item_id: string;
  readonly parent_id?: string | null;
  readonly destination_parent_id?: string | null;
  readonly name?: string;
  readonly previous_name?: string;
  readonly staged_file_ref?: string;
  readonly base_write_etag?: string;
  readonly base_content_sha256?: string;
  readonly idempotency_key?: string;
  readonly share_link_confirmed?: boolean;
  readonly existing_job_id?: string;
}

interface StubMatch {
  readonly method: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body_json?: Record<string, unknown>;
  readonly tus_metadata?: Readonly<Record<string, string>>;
  readonly upload_length?: number;
  readonly upload_offset?: number;
}

interface StubResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body_json?: unknown;
  readonly body_raw?: string;
  readonly body_base64?: string;
}

interface ServerStub {
  readonly id: string;
  readonly after_stub?: string;
  readonly when: StubMatch;
  readonly times?: number;
  readonly repeat?: boolean;
  readonly fault_injection?: boolean;
  readonly network_error?: string;
  readonly respond?: StubResponse;
}

interface JobStep {
  readonly status?: string;
  readonly http_status?: number;
  readonly fault_injection?: boolean;
  readonly error_code?: string;
  readonly attempts?: number;
  readonly max_attempts?: number;
  readonly last_error?: string;
  readonly progress?: Record<string, unknown>;
  readonly repeat?: boolean;
}

interface JobTransition {
  readonly job_id: string;
  readonly kind: string;
  readonly operation?: string;
  readonly item_name?: string;
  readonly min_job_lookups?: number;
  readonly steps: readonly JobStep[];
}

type VectorAction =
  | {
      readonly type: 'drain_until_quiescent';
      readonly max_passes?: number;
      readonly expect?: ExpectedOutcome;
    }
  | {
      readonly type: 'confirm_share_link_hold';
      readonly item_id: string;
    }
  | {
      readonly type: 'cancel_share_link_hold';
      readonly item_id: string;
    }
  | {
      readonly type: 'resolve_conflict';
      readonly item_id: string;
      readonly resolution: 'keep_mine' | 'keep_server' | 'keep_both';
      readonly device_name?: string;
    }
  | {
      readonly type: 'upgrade_capabilities';
      readonly capabilities: readonly string[];
    };

interface OrderEdge {
  readonly before: string;
  readonly before_occurrence?: number;
  readonly after: string;
  readonly after_occurrence?: number;
}

interface CallCountExpectation {
  readonly stub_id: string;
  readonly calls?: number;
  readonly min_calls?: number;
  readonly max_calls?: number;
}

interface ForbiddenCall {
  readonly method: string;
  readonly path: string;
}

type HeaderInvariant =
  | {
      readonly kind: 'header_equals';
      readonly stub_id: string;
      readonly occurrence?: number;
      readonly header: string;
      readonly value: string;
    }
  | {
      readonly kind: 'header_present' | 'header_absent';
      readonly stub_id: string;
      readonly occurrence?: number;
      readonly header: string;
    }
  | {
      readonly kind: 'json_field_equals';
      readonly stub_id: string;
      readonly occurrence?: number;
      readonly path: string;
      readonly value: unknown;
    }
  | {
      readonly kind: 'idempotency_key_reused' | 'idempotency_key_rotated';
      readonly first_stub_id: string;
      readonly first_occurrence?: number;
      readonly second_stub_id: string;
      readonly second_occurrence?: number;
    };

interface ChangeOutcomeExpectation {
  readonly change_id: string;
  readonly status?: string;
  readonly engine_class_outcome?: {
    readonly interactive: string;
    readonly headless_extension: string;
  };
  readonly job_id_cleared?: boolean;
  readonly idempotency_key_rotated?: boolean;
}

interface ConflictExpectation {
  readonly item_id: string;
  readonly kind: string;
  readonly state?: 'staged' | 'resolved' | 'absent';
  readonly remote_write_etag?: string;
  readonly last_modified_device_name?: string;
  readonly last_modified_source?: string;
  readonly stranded_children?: readonly string[];
}

interface ShareLinkHoldExpectation {
  readonly item_id: string;
  readonly state: 'held' | 'confirmed_revoked' | 'cancelled_kept' | 'absent';
  readonly active_share_count?: number;
}

interface FinalItemExpectation {
  readonly logical_id?: string;
  readonly server_id?: string;
  readonly parent_id?: string | null;
  readonly name?: string;
  readonly kind?: 'file' | 'folder';
  readonly write_etag?: string;
  readonly content_sha256?: string;
  readonly content_utf8?: string;
  readonly trashed?: boolean;
  readonly tags?: readonly string[];
  readonly conflict_copy_of?: string;
}

interface ExpectedOutcome {
  readonly request_order?: readonly OrderEdge[];
  readonly must_call?: readonly CallCountExpectation[];
  readonly must_not_call?: readonly ForbiddenCall[];
  readonly header_invariants?: readonly HeaderInvariant[];
  readonly change_outcomes?: readonly ChangeOutcomeExpectation[];
  readonly conflicts?: readonly ConflictExpectation[];
  readonly expect_no_conflicts?: boolean;
  readonly share_link_holds?: readonly ShareLinkHoldExpectation[];
  readonly final_items?: readonly FinalItemExpectation[];
  readonly instance_reachable?: boolean;
}

// -----------------------------------------------------------------------------
// Template expansion & JSON subset matching helpers
// -----------------------------------------------------------------------------

function expandTemplateString(input: string, bindings: Readonly<Record<string, string>>): string {
  return input.replace(/\{\{([^}]+)\}\}/g, (_match, key: string) => {
    const replacement = bindings[key];
    if (replacement === undefined) {
      throw new Error(`Unresolved template placeholder "{{${key}}}" in scripted_server.`);
    }
    return replacement;
  });
}

function expandTemplateValue<T>(value: T, bindings: Readonly<Record<string, string>>): T {
  if (typeof value === 'string') {
    return expandTemplateString(value, bindings) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandTemplateValue(item, bindings)) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[expandTemplateString(k, bindings)] = expandTemplateValue(v, bindings);
    }
    return out as T;
  }
  return value;
}

function jsonSubsetMatches(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== 'object') {
    return actual === expected;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) {
      return false;
    }
    return expected.every((el, idx) => jsonSubsetMatches(actual[idx], el));
  }
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) {
    return false;
  }
  const actualObj = actual as Record<string, unknown>;
  for (const [key, expVal] of Object.entries(expected as Record<string, unknown>)) {
    if (!(key in actualObj) || !jsonSubsetMatches(actualObj[key], expVal)) {
      return false;
    }
  }
  return true;
}

function parseTusMetadataHeader(headerValue: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headerValue) {
    return out;
  }
  for (const entry of headerValue.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) {
      continue;
    }
    const spaceIdx = trimmed.indexOf(' ');
    if (spaceIdx < 0) {
      out[trimmed] = '';
      continue;
    }
    const key = trimmed.slice(0, spaceIdx).trim();
    const b64 = trimmed.slice(spaceIdx + 1).trim();
    out[key] = Buffer.from(b64, 'base64').toString('utf8');
  }
  return out;
}

function decodeStagedBytes(file: InitialStagedFile): Uint8Array {
  if (typeof file.content_utf8 === 'string') {
    return new TextEncoder().encode(file.content_utf8);
  }
  if (typeof file.content_base64 === 'string') {
    return new Uint8Array(Buffer.from(file.content_base64, 'base64'));
  }
  throw new Error(`Staged file "${file.ref}" missing content_utf8/content_base64.`);
}

function isMutatingMethod(method: string): boolean {
  const upper = method.toUpperCase();
  return upper === 'POST' || upper === 'PUT' || upper === 'PATCH' || upper === 'DELETE';
}

function resolveDottedJsonPath(root: unknown, dottedPath: string): unknown {
  let cur: unknown = root;
  for (const segment of dottedPath.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[segment];
  }
  return cur;
}

// -----------------------------------------------------------------------------
// Scripted Drive contract server (driven via injected fetchImpl)
// -----------------------------------------------------------------------------

interface RecordedRequest {
  readonly orderIdx: number;
  readonly stubId: string | null;
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly headers: Record<string, string>;
  readonly rawBody: Uint8Array;
}

interface JobRuntimeState {
  readonly spec: JobTransition;
  stepIdx: number;
  lookups: number;
}

function createScriptedContractServer(vector: ContractVector) {
  const bindings = vector.scripted_server.bindings ?? {};
  const stubs = vector.scripted_server.stubs.map((stub) => expandTemplateValue(stub, bindings));
  const stubMatchCounts = new Map<string, number>();

  const jobs = new Map<string, JobRuntimeState>();
  for (const jt of vector.scripted_server.job_transitions ?? []) {
    jobs.set(jt.job_id, { spec: jt, stepIdx: 0, lookups: 0 });
  }

  const observationalItems = new Map<string, Record<string, unknown>>();
  const remoteItemBytes = new Map<string, Uint8Array>();

  for (const item of vector.initial_state.remote_items ?? []) {
    const obj: Record<string, unknown> = {
      id: item.id,
      name: item.name,
      kind: item.kind,
      size_bytes: item.size_bytes ?? 0,
      path: item.path,
      starred: item.starred ?? false,
      hidden: item.hidden ?? false,
    };
    if (item.parent_id !== undefined && item.parent_id !== null) {
      obj.parent_id = item.parent_id;
    }
    if (item.mime_type) obj.mime_type = item.mime_type;
    if (item.write_etag) obj.write_etag = item.write_etag;
    if (item.content_sha256) obj.content_sha256 = item.content_sha256;
    if (item.modified_at) obj.modified_at = item.modified_at;
    if (item.last_modified_device_name) {
      obj.last_modified_device_name = item.last_modified_device_name;
    }
    if (item.last_modified_source) obj.last_modified_source = item.last_modified_source;
    observationalItems.set(item.id, obj);

    if (typeof item.content_utf8 === 'string') {
      remoteItemBytes.set(item.id, new TextEncoder().encode(item.content_utf8));
    } else if (typeof item.content_base64 === 'string') {
      remoteItemBytes.set(item.id, new Uint8Array(Buffer.from(item.content_base64, 'base64')));
    }
  }

  const obs = vector.scripted_server.observational_defaults;
  for (const rawItem of obs?.items ?? []) {
    const expanded = expandTemplateValue(rawItem, bindings);
    if (typeof expanded.id === 'string') {
      observationalItems.set(expanded.id, expanded);
    }
  }
  const observationalDriveJobs = (obs?.drive_jobs ?? []).map((entry) =>
    expandTemplateValue(entry, bindings),
  );
  const strictUnmatchedMutations = obs?.strict_unmatched_mutations ?? true;

  const recordedRequests: RecordedRequest[] = [];
  const unmatchedMutations: string[] = [];
  const committedUploadServerIds = new Set<string>();
  const uploadedBytesByServerId = new Map<string, Uint8Array>();
  const tusBuffers = new Map<string, Uint8Array>();

  function buildResponse(resp: StubResponse): Response {
    const headers = new Headers();
    for (const [k, v] of Object.entries(resp.headers ?? {})) {
      headers.set(k, v);
    }
    if (resp.status === 204 || resp.status === 304) {
      return new Response(null, { status: resp.status, headers });
    }
    if (resp.body_json !== undefined) {
      if (!headers.has('content-type')) {
        headers.set('content-type', 'application/json');
      }
      return new Response(JSON.stringify(resp.body_json), { status: resp.status, headers });
    }
    if (resp.body_raw !== undefined) {
      return new Response(resp.body_raw, { status: resp.status, headers });
    }
    if (resp.body_base64 !== undefined) {
      const bytes = new Uint8Array(Buffer.from(resp.body_base64, 'base64'));
      return new Response(bytes, { status: resp.status, headers });
    }
    return new Response(null, { status: resp.status, headers });
  }

  function stubMatchesRequest(
    stub: ServerStub,
    method: string,
    pathname: string,
    query: Record<string, string>,
    headers: Record<string, string>,
    rawBody: Uint8Array,
  ): boolean {
    if (stub.after_stub && (stubMatchCounts.get(stub.after_stub) ?? 0) < 1) {
      return false;
    }
    const used = stubMatchCounts.get(stub.id) ?? 0;
    if (!stub.repeat) {
      const limit = stub.times ?? 1;
      if (used >= limit) {
        return false;
      }
    }
    if (stub.when.method.toUpperCase() !== method) {
      return false;
    }
    if (stub.when.path !== pathname) {
      return false;
    }
    // Subset query matching, with create_only collision guard on simple upload.
    const expectedQuery = stub.when.query ?? {};
    for (const [k, v] of Object.entries(expectedQuery)) {
      if (query[k] !== v) {
        return false;
      }
    }
    if (
      method === 'POST' &&
      pathname === '/api/v1/drive/items/upload' &&
      !('collision' in expectedQuery)
    ) {
      const reqCollision = query.collision;
      if (reqCollision === 'replace' || reqCollision === 'keep_both') {
        return false;
      }
    }

    // Header matching (case-insensitive keys).
    for (const [k, v] of Object.entries(stub.when.headers ?? {})) {
      if (headers[k.toLowerCase()] !== v) {
        return false;
      }
    }

    // tus Upload-Length / Upload-Offset / Upload-Metadata matching.
    if (stub.when.upload_length !== undefined) {
      if (Number(headers['upload-length']) !== stub.when.upload_length) {
        return false;
      }
    }
    if (stub.when.upload_offset !== undefined) {
      if (Number(headers['upload-offset']) !== stub.when.upload_offset) {
        return false;
      }
    }
    if (stub.when.tus_metadata) {
      const reqMeta = parseTusMetadataHeader(headers['upload-metadata'] ?? null);
      for (const [k, v] of Object.entries(stub.when.tus_metadata)) {
        if (reqMeta[k] !== v) {
          return false;
        }
      }
      if (
        method === 'POST' &&
        pathname === '/api/v1/uploads' &&
        !('collision' in stub.when.tus_metadata)
      ) {
        const reqCollision = reqMeta.collision;
        if (reqCollision === 'replace' || reqCollision === 'keep_both') {
          return false;
        }
      }
    }

    // Recursive JSON subset matching on request body.
    if (stub.when.body_json !== undefined) {
      if (rawBody.byteLength === 0) {
        return false;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(rawBody)) as unknown;
      } catch {
        return false;
      }
      if (!jsonSubsetMatches(parsed, stub.when.body_json)) {
        return false;
      }
    }

    return true;
  }

  function recordUploadedBytesIfApplicable(
    method: string,
    pathname: string,
    headers: Record<string, string>,
    rawBody: Uint8Array,
    resp: StubResponse,
  ): void {
    if (method === 'POST' && pathname === '/api/v1/drive/items/upload') {
      if (
        resp.status >= 200 &&
        resp.status < 300 &&
        resp.body_json &&
        typeof resp.body_json === 'object'
      ) {
        const id = (resp.body_json as Record<string, unknown>).id;
        if (typeof id === 'string') {
          committedUploadServerIds.add(id);
          uploadedBytesByServerId.set(id, new Uint8Array(rawBody));
          observationalItems.set(id, resp.body_json as Record<string, unknown>);
        }
      }
      return;
    }
    if (method === 'POST' && pathname === '/api/v1/uploads' && resp.status === 201) {
      const loc = resp.headers?.Location ?? resp.headers?.location;
      if (loc) {
        const locPath = loc.startsWith('http') ? new URL(loc).pathname : loc;
        tusBuffers.set(locPath, new Uint8Array(0));
      }
      return;
    }
    if (method === 'PATCH' && pathname.startsWith('/api/v1/uploads/')) {
      const offset = Number(headers['upload-offset'] ?? '0');
      if (resp.status >= 200 && resp.status < 300) {
        const prev = tusBuffers.get(pathname) ?? new Uint8Array(0);
        const end = offset + rawBody.byteLength;
        const next = new Uint8Array(Math.max(prev.byteLength, end));
        next.set(prev, 0);
        next.set(rawBody, offset);
        tusBuffers.set(pathname, next);

        const itemId = resp.headers?.['X-Outpost-Item-Id'] ?? resp.headers?.['x-outpost-item-id'];
        if (itemId) {
          committedUploadServerIds.add(itemId);
          uploadedBytesByServerId.set(itemId, new Uint8Array(next));
        }
      } else if (resp.status === 409) {
        const bodyObj =
          resp.body_json && typeof resp.body_json === 'object' && !Array.isArray(resp.body_json)
            ? (resp.body_json as Record<string, unknown>)
            : null;
        if (bodyObj?.code === 'upload_offset_mismatch') {
          const headerOffset =
            resp.headers?.['Upload-Offset'] ?? resp.headers?.['upload-offset'] ?? null;
          const serverOffset =
            headerOffset !== null
              ? Number(headerOffset)
              : typeof bodyObj.upload_offset === 'number'
                ? bodyObj.upload_offset
                : NaN;
          if (
            Number.isFinite(serverOffset) &&
            offset <= serverOffset &&
            offset + rawBody.byteLength >= serverOffset
          ) {
            const prefixLen = serverOffset - offset;
            const prev = tusBuffers.get(pathname) ?? new Uint8Array(0);
            const next = new Uint8Array(Math.max(prev.byteLength, serverOffset));
            next.set(prev, 0);
            next.set(rawBody.subarray(0, prefixLen), offset);
            tusBuffers.set(pathname, next);
          }
        }
      }
    }
  }

  function handleJobLookup(jobId: string): Response | null {
    const rt = jobs.get(jobId);
    if (!rt) {
      return null;
    }
    rt.lookups += 1;
    const step = rt.spec.steps[Math.min(rt.stepIdx, rt.spec.steps.length - 1)]!;
    if (!step.repeat && rt.stepIdx + 1 < rt.spec.steps.length) {
      rt.stepIdx += 1;
    }
    if (step.http_status && step.http_status >= 400) {
      const code = step.error_code ?? 'not_found';
      return new Response(
        JSON.stringify({
          type: `urn:outpost:error:${code}`,
          title: step.http_status === 404 ? 'Not Found' : 'Error',
          status: step.http_status,
          code,
          detail: step.last_error ?? 'Job not found',
        }),
        { status: step.http_status, headers: { 'Content-Type': 'application/problem+json' } },
      );
    }
    const body: Record<string, unknown> = {
      id: rt.spec.job_id,
      kind: rt.spec.kind,
      status: step.status ?? 'succeeded',
      attempts: step.attempts ?? 1,
      max_attempts: step.max_attempts ?? 3,
    };
    if (step.last_error !== undefined) body.last_error = step.last_error;
    if (step.progress !== undefined) body.progress = step.progress;
    return new Response(JSON.stringify(body), {
      status: step.http_status ?? 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
    });
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const pathname = url.pathname;
    const query: Record<string, string> = {};
    url.searchParams.forEach((value, key) => {
      query[key] = value;
    });
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    let rawBody = new Uint8Array(0);
    if (method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') {
      if (init?.body instanceof Uint8Array) {
        rawBody = new Uint8Array(init.body);
      } else if (typeof init?.body === 'string') {
        rawBody = new TextEncoder().encode(init.body);
      } else if (typeof request.arrayBuffer === 'function') {
        rawBody = new Uint8Array(await request.arrayBuffer());
      } else {
        rawBody = new TextEncoder().encode(await request.text());
      }
    }

    // 1. Try matching explicit stubs in declaration order.
    for (const stub of stubs) {
      if (stubMatchesRequest(stub, method, pathname, query, headers, rawBody)) {
        stubMatchCounts.set(stub.id, (stubMatchCounts.get(stub.id) ?? 0) + 1);
        recordedRequests.push({
          orderIdx: recordedRequests.length,
          stubId: stub.id,
          method,
          path: pathname,
          query,
          headers,
          rawBody,
        });
        if (stub.network_error) {
          throw new TypeError(`Simulated network error: ${stub.network_error}`);
        }
        const resp = stub.respond!;
        recordUploadedBytesIfApplicable(method, pathname, headers, rawBody, resp);
        return buildResponse(resp);
      }
    }

    // 2. Try job transitions (`GET /api/v1/jobs/{jobId}`).
    if (method === 'GET' && pathname.startsWith('/api/v1/jobs/')) {
      const jobId = decodeURIComponent(pathname.slice('/api/v1/jobs/'.length));
      const jobResp = handleJobLookup(jobId);
      if (jobResp) {
        recordedRequests.push({
          orderIdx: recordedRequests.length,
          stubId: null,
          method,
          path: pathname,
          query,
          headers,
          rawBody,
        });
        return jobResp;
      }
    }

    // 3. Observational defaults for read-only endpoints.
    recordedRequests.push({
      orderIdx: recordedRequests.length,
      stubId: null,
      method,
      path: pathname,
      query,
      headers,
      rawBody,
    });

    if (method === 'GET' && pathname === '/api/v1/drive/jobs') {
      return new Response(JSON.stringify({ jobs: observationalDriveJobs }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (method === 'GET' && pathname === '/api/v1/drive/items') {
      const recursive = query.recursive === 'true';
      const parentId = query.parent_id ?? null;
      const items = [...observationalItems.values()].filter((item) => {
        if (recursive) return true;
        const itemParent = (item.parent_id as string | null | undefined) ?? null;
        return itemParent === parentId;
      });
      return new Response(
        JSON.stringify({ items, breadcrumbs: [], next_cursor: '', has_more: false }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (method === 'GET' && pathname.startsWith('/api/v1/drive/items/')) {
      const rest = pathname.slice('/api/v1/drive/items/'.length);
      if (rest.endsWith('/download')) {
        const itemId = decodeURIComponent(rest.slice(0, -'/download'.length));
        const bytes = remoteItemBytes.get(itemId);
        if (bytes) {
          return new Response(new Uint8Array(bytes), {
            status: 200,
            headers: { 'Content-Type': 'application/octet-stream' },
          });
        }
        return new Response(JSON.stringify({ code: 'not_found', detail: 'Item not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/problem+json' },
        });
      }
      const itemId = decodeURIComponent(rest);
      const item = observationalItems.get(itemId);
      if (item) {
        return new Response(JSON.stringify(item), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ code: 'not_found', detail: 'Item not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/problem+json' },
      });
    }

    if (isMutatingMethod(method) && strictUnmatchedMutations) {
      unmatchedMutations.push(
        `${method} ${pathname} query=${JSON.stringify(query)} body=${new TextDecoder().decode(rawBody)}`,
      );
    }
    return new Response(
      JSON.stringify({
        code: 'unmatched_stub',
        detail: `No stub matched ${method} ${pathname}`,
      }),
      { status: 500, headers: { 'Content-Type': 'application/problem+json' } },
    );
  };

  return {
    fetchImpl,
    recordedRequests,
    unmatchedMutations,
    stubMatchCounts,
    getJobLookupCount: (jobId: string) => jobs.get(jobId)?.lookups ?? 0,
    wasUploaded: (serverId: string) => committedUploadServerIds.has(serverId),
    getUploadedBytes: (serverId: string) => uploadedBytesByServerId.get(serverId) ?? null,
  };
}

// -----------------------------------------------------------------------------
// Deterministic fake clock (zero wall-clock sleeps)
// -----------------------------------------------------------------------------

function createDeterministicClock(initialIso: string) {
  let nowMs = Date.parse(initialIso);
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid metadata.now timestamp: "${initialIso}"`);
  }
  let nextTimerId = 1;
  const clock: QueueClock = {
    now: () => nowMs,
    nowIso: () => new Date(nowMs).toISOString(),
    setTimeout: () => nextTimerId++ as unknown as SyncTimerHandle,
    clearTimeout: () => undefined,
  };
  return {
    clock,
    nowMs: () => nowMs,
    advanceTo(targetMs: number) {
      if (targetMs > nowMs) {
        nowMs = targetMs;
      }
    },
  };
}

// -----------------------------------------------------------------------------
// Vector runner
// -----------------------------------------------------------------------------

async function runContractVector(vector: ContractVector): Promise<void> {
  const vectorId = vector.metadata.id;
  const dir = await mkdtemp(path.join(tmpdir(), `outpost-drive-contract-${vectorId}-`));
  const driver = createNodeSqliteDriver();
  const binaryFiles = createNodeBinaryFileStore();
  const filesystem = createNodeStorageFilesystem();
  const pendingUploadsDir = path.join(dir, 'pending-uploads');
  const durableStore = await openDurableDatabase({
    dbPath: path.join(dir, 'durable.db'),
    driver,
  });
  const cacheStore = (
    await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver,
    })
  ).store;

  const nowIso = vector.metadata.now ?? DEFAULT_NOW_ISO;
  const detClock = createDeterministicClock(nowIso);
  const driveStagingStore = createDurableDriveStagingStore({
    durableStore,
    now: () => detClock.clock.nowIso(),
  });

  let capabilities: readonly string[] = vector.metadata.capabilities ?? DEFAULT_FULL_CAPABILITIES;
  const deviceName = vector.metadata.device_name ?? 'Contract Device';
  const bindings = vector.scripted_server.bindings ?? {};
  const server = createScriptedContractServer(vector);
  const reachability = createInstanceReachabilityTracker({
    clock: detClock.clock,
    offlineDebounceMs: 0,
  });

  const registry = createPendingChangesRegistry();
  registerDriveReplayRules(registry, {
    durableStore,
    driveStagingStore,
    binaryFiles,
    filesystem,
    pendingUploadsDir,
    getCapabilities: () => capabilities,
    isCapabilitiesLoaded: () => true,
    getLocalDeviceName: () => deviceName,
    ...(vector.metadata.upload_limits?.simple_upload_max_bytes !== undefined
      ? { maxSimpleUploadBytes: vector.metadata.upload_limits.simple_upload_max_bytes }
      : {}),
    ...(vector.metadata.upload_limits?.tus_chunk_size_bytes !== undefined
      ? { tusChunkBytes: vector.metadata.upload_limits.tus_chunk_size_bytes }
      : {}),
  });

  let terminalRevokedCalled = false;
  let allowReplay = false;
  const engine = createPendingChangesEngine({
    instanceUrl: 'https://outpost.contract.test',
    durableStore,
    cacheStore,
    registry,
    authSession: {
      state: {
        status: 'signed_in',
        instanceUrl: 'https://outpost.contract.test',
        familyId: 'oaf_contract_test',
        userId: 'usr_contract',
        protocolStatus: 'compatible',
        capabilities,
      },
      getAccessToken: async () => 'contract-access-token',
      // Non-revoked local refresh: no unstubbed HTTP calls against the scripted Drive server.
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'contract-access-token-refreshed',
        accessExpiresAt: '2026-12-01T13:00:00Z',
      }),
      signOut: async () => undefined,
    },
    reachability,
    clock: detClock.clock,
    fetchImpl: server.fetchImpl,
    maxConcurrency: 1,
    replayFilter: () => allowReplay,
    onTerminalAuthRejection: () => {
      terminalRevokedCalled = true;
    },
  });

  // Bidirectional logical `tmp_*` <-> native TS `local_drv_*` ID translation.
  const logicalToNative = new Map<string, string>();
  const nativeToLogical = new Map<string, string>();
  const itemKindById = new Map<string, 'file' | 'folder'>();
  const initialRemoteById = new Map<string, InitialRemoteItem>();
  const initialIdempotencyKeys = new Map<string, string>();
  const initialChangeById = new Map<string, InitialPendingChange>();

  const completedChangeIds = new Set<string>();
  const discardedChangeIds = new Set<string>();
  const confirmedHoldItemIds = new Set<string>();
  const cancelledHoldItemIds = new Set<string>();
  const trashedServerIds = new Set<string>();
  const resolvedConflicts = new Set<string>();
  const foldedChangeIdsByReplacementId = new Map<string, string[]>();
  const conflictCopyLocalIdsByOrigin = new Map<string, string[]>();
  const restoredBytesByServerId = new Map<string, Uint8Array>();

  function toNativeId(id: string | null | undefined, kindHint?: 'file' | 'folder'): string | null {
    if (id === null || id === undefined) {
      return null;
    }
    if (!id.startsWith('tmp_')) {
      return id;
    }
    const existing = logicalToNative.get(id);
    if (existing) {
      return existing;
    }
    const isFolder = kindHint === 'folder' || id.includes('folder');
    const nativeId = `${isFolder ? LOCAL_DRIVE_FOLDER_ID_PREFIX : LOCAL_DRIVE_FILE_ID_PREFIX}${id}`;
    logicalToNative.set(id, nativeId);
    nativeToLogical.set(nativeId, id);
    return nativeId;
  }

  function toLogicalId(nativeId: string): string {
    return nativeToLogical.get(nativeId) ?? nativeId;
  }

  try {
    // 1. Seed initial remote items into drive_pending_links.
    for (const item of vector.initial_state.remote_items ?? []) {
      initialRemoteById.set(item.id, item);
      itemKindById.set(item.id, item.kind);
      await driveStagingStore.upsertLink({
        localId: item.id,
        serverId: item.id,
        kind: item.kind,
        parentId: item.parent_id ?? null,
        name: item.name,
        writeEtag: item.write_etag ?? null,
        contentSha256: item.content_sha256 ?? null,
        etagTrusted: Boolean(item.write_etag),
      });
    }

    // 2. Stage local files on disk via BinaryFileStore.
    const stagedFiles = new Map<
      string,
      {
        readonly relPath: string;
        readonly bytes: Uint8Array;
        readonly contentSha256: string;
        readonly mimeType: string | null;
      }
    >();
    for (const sf of vector.initial_state.staged_files ?? []) {
      const bytes = decodeStagedBytes(sf);
      const computedSha = sha256HexBytes(bytes);
      if (sf.content_sha256) {
        expect(computedSha).toBe(sf.content_sha256.toLowerCase());
      }
      const relPath = `drive-pending/staged/${sf.ref}`;
      const fullPath = joinStoragePath(pendingUploadsDir, relPath);
      await filesystem.ensureDir(joinStoragePath(pendingUploadsDir, 'drive-pending', 'staged'));
      await binaryFiles.writeBytes(fullPath, bytes);
      stagedFiles.set(sf.ref, {
        relPath,
        bytes,
        contentSha256: computedSha,
        mimeType: sf.mime_type ?? null,
      });
    }

    // Pre-scan pending changes to know item kinds for logical temp IDs.
    for (const chg of vector.initial_state.pending_changes) {
      if (chg.op === 'create_folder') {
        itemKindById.set(chg.item_id, 'folder');
      } else if (chg.op === 'create_file' || chg.op === 'edit_file') {
        itemKindById.set(chg.item_id, 'file');
      }
    }

    // 3. Seed pending_changes directly into durableStore in exact array order
    //    (zero pre-drain coalescing, preserving vector order & causal dependencies).
    for (const chg of vector.initial_state.pending_changes) {
      initialChangeById.set(chg.id, chg);
      const itemKind: 'file' | 'folder' =
        itemKindById.get(chg.item_id) ?? (chg.op === 'create_folder' ? 'folder' : 'file');
      const nativeItemId = toNativeId(chg.item_id, itemKind)!;
      const nativeParentId =
        chg.parent_id !== undefined ? toNativeId(chg.parent_id, 'folder') : undefined;
      const nativeDestId =
        chg.destination_parent_id !== undefined
          ? toNativeId(chg.destination_parent_id, 'folder')
          : undefined;

      const idempotencyKey = chg.idempotency_key ?? newIdempotencyKey();
      initialIdempotencyKeys.set(chg.id, idempotencyKey);

      let action: DrivePendingAction;
      let payload: unknown;
      let ifMatch: string | null = chg.base_write_etag ?? null;
      let depCandidate: CausalDependencyCandidate;

      switch (chg.op) {
        case 'create_folder': {
          action = DRIVE_PENDING_ACTIONS.FOLDER_CREATE;
          const folderName = chg.name ?? 'Folder';
          await driveStagingStore.upsertLink({
            localId: nativeItemId,
            kind: 'folder',
            parentId: nativeParentId ?? null,
            name: folderName,
            createDispatched: false,
            createIdempotencyKey: idempotencyKey,
          });
          payload = {
            localFolderId: nativeItemId,
            name: folderName,
            parentId: nativeParentId ?? null,
            localModifiedAt: nowIso,
            localDeviceName: deviceName,
          } satisfies DriveFolderCreatePayload;
          ifMatch = null;
          depCandidate = {
            action,
            entityId: nativeItemId,
            kind: 'folder',
            parentId: nativeParentId ?? null,
            targetName: folderName,
          };
          break;
        }
        case 'create_file': {
          action = DRIVE_PENDING_ACTIONS.FILE_CREATE;
          const fileName = chg.name ?? 'file.bin';
          const staged = chg.staged_file_ref ? stagedFiles.get(chg.staged_file_ref) : undefined;
          if (!staged) {
            throw new Error(
              `[${vectorId}] create_file "${chg.id}" references missing staged_file_ref "${chg.staged_file_ref}".`,
            );
          }
          await driveStagingStore.upsertLink({
            localId: nativeItemId,
            kind: 'file',
            parentId: nativeParentId ?? null,
            name: fileName,
            contentSha256: staged.contentSha256,
            createDispatched: false,
            createIdempotencyKey: idempotencyKey,
          });
          payload = {
            localItemId: nativeItemId,
            name: fileName,
            parentId: nativeParentId ?? null,
            ...(staged.mimeType ? { mimeType: staged.mimeType } : {}),
            byteSize: staged.bytes.byteLength,
            contentSha256: staged.contentSha256,
            localRelPath: staged.relPath,
            localModifiedAt: nowIso,
            localDeviceName: deviceName,
            collisionPolicy: 'create_only',
          } satisfies DriveFileCreatePayload;
          ifMatch = null;
          depCandidate = {
            action,
            entityId: nativeItemId,
            kind: 'file',
            parentId: nativeParentId ?? null,
            targetName: fileName,
          };
          break;
        }
        case 'edit_file': {
          action = DRIVE_PENDING_ACTIONS.FILE_EDIT;
          const remote = initialRemoteById.get(chg.item_id);
          const fileName = chg.name ?? remote?.name ?? 'file.bin';
          const resolvedParent =
            nativeParentId !== undefined ? nativeParentId : (remote?.parent_id ?? null);
          const staged = chg.staged_file_ref ? stagedFiles.get(chg.staged_file_ref) : undefined;
          if (!staged) {
            throw new Error(
              `[${vectorId}] edit_file "${chg.id}" references missing staged_file_ref "${chg.staged_file_ref}".`,
            );
          }
          const baseWriteEtag = chg.base_write_etag ?? remote?.write_etag ?? null;
          const baseContentSha256 = chg.base_content_sha256 ?? remote?.content_sha256 ?? null;
          ifMatch = baseWriteEtag;
          payload = {
            itemId: nativeItemId,
            name: fileName,
            parentId: resolvedParent,
            ...(staged.mimeType ? { mimeType: staged.mimeType } : {}),
            byteSize: staged.bytes.byteLength,
            contentSha256: staged.contentSha256,
            localRelPath: staged.relPath,
            ...(baseWriteEtag ? { baseWriteEtag } : {}),
            ...(baseContentSha256 ? { baseContentSha256 } : {}),
            localModifiedAt: nowIso,
            localDeviceName: deviceName,
          } satisfies DriveFileEditPayload;
          depCandidate = {
            action,
            entityId: nativeItemId,
            kind: 'file',
            parentId: resolvedParent,
          };
          break;
        }
        case 'rename': {
          action = DRIVE_PENDING_ACTIONS.ITEM_RENAME;
          const remote = initialRemoteById.get(chg.item_id);
          const resolvedParent =
            nativeParentId !== undefined ? nativeParentId : (remote?.parent_id ?? null);
          const baseWriteEtag = chg.base_write_etag ?? null;
          const baseContentSha256 = chg.base_content_sha256 ?? remote?.content_sha256 ?? null;
          ifMatch = baseWriteEtag;
          payload = {
            itemId: nativeItemId,
            kind: itemKind,
            name: chg.name ?? 'renamed',
            previousName: chg.previous_name ?? remote?.name ?? chg.name ?? 'item',
            parentId: resolvedParent,
            ...(baseWriteEtag ? { expectedWriteEtag: baseWriteEtag } : {}),
            ...(baseContentSha256 ? { baseContentSha256 } : {}),
            localModifiedAt: nowIso,
            localDeviceName: deviceName,
            ...(chg.existing_job_id ? { renameJobId: chg.existing_job_id } : {}),
          } satisfies DriveItemRenamePayload;
          depCandidate = {
            action,
            entityId: nativeItemId,
            kind: itemKind,
            parentId: resolvedParent,
            targetName: chg.name ?? 'renamed',
          };
          break;
        }
        case 'move': {
          action = DRIVE_PENDING_ACTIONS.ITEM_MOVE;
          const remote = initialRemoteById.get(chg.item_id);
          const sourceParent =
            nativeParentId !== undefined ? nativeParentId : (remote?.parent_id ?? null);
          const destinationId = nativeDestId ?? null;
          const baseWriteEtag = chg.base_write_etag ?? null;
          const baseContentSha256 = chg.base_content_sha256 ?? remote?.content_sha256 ?? null;
          ifMatch = baseWriteEtag;
          payload = {
            itemId: nativeItemId,
            kind: itemKind,
            name: chg.name ?? remote?.name ?? 'item',
            sourceParentId: sourceParent,
            destinationId,
            ...(baseWriteEtag ? { expectedWriteEtag: baseWriteEtag } : {}),
            ...(baseContentSha256 ? { baseContentSha256 } : {}),
            localModifiedAt: nowIso,
            localDeviceName: deviceName,
            ...(chg.existing_job_id ? { moveJobId: chg.existing_job_id } : {}),
          } satisfies DriveItemMovePayload;
          depCandidate = {
            action,
            entityId: nativeItemId,
            kind: itemKind,
            parentId: sourceParent,
            destinationId,
            targetName: chg.name ?? remote?.name ?? 'item',
          };
          break;
        }
        case 'trash': {
          action = DRIVE_PENDING_ACTIONS.ITEM_TRASH;
          const remote = initialRemoteById.get(chg.item_id);
          const resolvedParent =
            nativeParentId !== undefined ? nativeParentId : (remote?.parent_id ?? null);
          const baseWriteEtag = chg.base_write_etag ?? null;
          const baseContentSha256 = chg.base_content_sha256 ?? remote?.content_sha256 ?? null;
          ifMatch = baseWriteEtag;
          payload = {
            itemId: nativeItemId,
            name: chg.name ?? remote?.name ?? 'item',
            kind: itemKind,
            parentId: resolvedParent,
            confirmedActiveShareCount: chg.share_link_confirmed ? 999 : 0,
            ...(baseWriteEtag ? { expectedWriteEtag: baseWriteEtag } : {}),
            ...(baseContentSha256 ? { baseContentSha256 } : {}),
            localModifiedAt: nowIso,
            localDeviceName: deviceName,
            ...(chg.existing_job_id ? { trashJobId: chg.existing_job_id } : {}),
          } satisfies DriveItemTrashPayload;
          depCandidate = {
            action,
            entityId: nativeItemId,
            kind: itemKind,
            parentId: resolvedParent,
          };
          break;
        }
      }

      const dependsOnIds = await discoverCausalDriveDependencies(
        durableStore,
        depCandidate,
        driveStagingStore,
      );

      await durableStore.enqueuePendingChange({
        id: chg.id,
        itemKey: driveItemQueueKey(nativeItemId),
        entityType: 'drive',
        entityId: nativeItemId,
        action,
        payload,
        idempotencyKey,
        ifMatch,
        dependsOnIds,
        status: 'pending',
        createdAt: nowIso,
      });
    }

    // Helper: capture observable fingerprint for quiescent detection.
    async function computeStateFingerprint(): Promise<string> {
      const items = await durableStore.listPendingChanges();
      const conflicts = await driveStagingStore.listConflicts();
      const links = await driveStagingStore.listLinks();
      return JSON.stringify({
        items: items.map((r) => [r.id, r.status, r.attemptCount, r.nextRetryAt, r.lastErrorCode]),
        conflicts: conflicts.map((c) => [c.pendingChangeId, c.conflictKind, c.serverWriteEtag]),
        links: links.map((l) => [l.localId, l.serverId, l.name, l.parentId, l.writeEtag]),
      });
    }

    let engineStarted = false;

    async function drainUntilQuiescent(maxPasses: number): Promise<void> {
      const trackedBeforeIds = new Map<string, PendingChangeRecord>();
      for (const row of await durableStore.listPendingChanges()) {
        trackedBeforeIds.set(row.id, row);
      }

      allowReplay = true;
      try {
        if (!engineStarted) {
          engineStarted = true;
          await engine.start();
        }
        for (let pass = 0; pass < maxPasses; pass += 1) {
          const reqCountBefore = server.recordedRequests.length;
          const fpBefore = await computeStateFingerprint();

          let snap;
          if (pass === 0) {
            snap = await engine.flush({ ignoreBackoff: true });
          } else {
            const curSnap = engine.getSnapshot();
            if (curSnap.nextRetryAt !== null) {
              const targetMs = Date.parse(curSnap.nextRetryAt);
              if (Number.isFinite(targetMs)) {
                detClock.advanceTo(targetMs);
              }
            }
            snap = await engine.flush();
          }

          // Capture any newly added rows (e.g. conflict copies) and mark completed rows.
          const remainingIds = new Set(snap.items.map((r) => r.id));
          for (const r of snap.items) {
            if (!trackedBeforeIds.has(r.id)) {
              trackedBeforeIds.set(r.id, r);
            }
          }
          for (const [id, row] of trackedBeforeIds) {
            if (!remainingIds.has(id) && !discardedChangeIds.has(id)) {
              completedChangeIds.add(id);
              for (const foldedId of foldedChangeIdsByReplacementId.get(id) ?? []) {
                completedChangeIds.add(foldedId);
              }
              if (row.action === DRIVE_PENDING_ACTIONS.ITEM_TRASH) {
                const resolved = await driveStagingStore.resolveServerId(row.entityId);
                trashedServerIds.add(resolved ?? row.entityId);
              }
            }
          }

          // Transient outage (429 / 5xx / network / non-revoked 401): stop this drain action
          // immediately so sequential drain_until_quiescent actions (V13) advance one outage each.
          if (snap.lastPassAborted) {
            break;
          }

          // If nothing is pending or waiting retry, the queue is completely settled.
          if (
            snap.counts.pending === 0 &&
            snap.counts.waitingRetry === 0 &&
            snap.counts.inFlight === 0
          ) {
            break;
          }

          const fpAfter = await computeStateFingerprint();
          if (
            snap.nextRetryAt === null &&
            server.recordedRequests.length === reqCountBefore &&
            fpAfter === fpBefore
          ) {
            break;
          }
        }
      } finally {
        allowReplay = false;
      }
    }

    function classifyChangeStatus(
      changeId: string,
      allPending: readonly PendingChangeRecord[],
    ): string {
      const row = allPending.find((r) => r.id === changeId);
      if (!row) {
        if (discardedChangeIds.has(changeId)) {
          return 'discarded';
        }
        expect(completedChangeIds.has(changeId)).toBe(true);
        return 'completed';
      }
      if (row.status === 'conflict') {
        return 'conflict';
      }
      if (row.status === 'failed') {
        return 'parked_failed';
      }
      if (row.status === 'waiting_user') {
        if (row.lastErrorCode === DRIVE_QUEUE_ERROR_CODES.DELETE_ACTIVE_SHARE_HOLD) {
          return 'held_share_link';
        }
        if (
          row.lastErrorCode === DRIVE_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_MUTATION_PRECONDITIONS
        ) {
          return 'held_capability';
        }
        return 'held_preflight';
      }
      // `pending` / `in_flight`: check if blocked behind a conflicted or held predecessor
      // (either earlier on the same `itemKey` or transitively via `dependsOnIds`).
      const byId = new Map(allPending.map((r) => [r.id, r]));
      const visited = new Set<string>();
      const queue: PendingChangeRecord[] = [row];
      let blockedByConflict = false;
      let blockedByHold = false;
      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (visited.has(cur.id)) continue;
        visited.add(cur.id);
        for (const depId of cur.dependsOnIds) {
          const dep = byId.get(depId);
          if (!dep) continue;
          if (dep.status === 'conflict') blockedByConflict = true;
          else if (dep.status === 'waiting_user') blockedByHold = true;
          else queue.push(dep);
        }
        for (const other of allPending) {
          if (other.itemKey === cur.itemKey && other.seq < cur.seq) {
            if (other.status === 'conflict') blockedByConflict = true;
            else if (other.status === 'waiting_user') blockedByHold = true;
            else queue.push(other);
          }
        }
      }
      if (blockedByConflict) return 'blocked_by_conflict';
      if (blockedByHold) return 'blocked_by_hold';
      return 'retained_retryable';
    }

    function nthStubRequest(stubId: string, occurrence: number): RecordedRequest {
      const matches = server.recordedRequests.filter((r) => r.stubId === stubId);
      const found = matches[occurrence - 1];
      if (!found) {
        throw new Error(
          `[${vectorId}] Expected stub "${stubId}" occurrence #${occurrence}, found ${matches.length} call(s). Recorded: ${server.recordedRequests
            .map((r) => `${r.method} ${r.path}(${r.stubId ?? 'obs'})`)
            .join(', ')}`,
        );
      }
      return found;
    }

    async function assertExpected(expected: ExpectedOutcome, phase: string): Promise<void> {
      const ctx = `[${vectorId} @ ${phase}]`;

      // 1. Causal request ordering.
      for (const edge of expected.request_order ?? []) {
        const beforeReq = nthStubRequest(edge.before, edge.before_occurrence ?? 1);
        const afterReq = nthStubRequest(edge.after, edge.after_occurrence ?? 1);
        expect({
          ctx,
          edge,
          beforeIdx: beforeReq.orderIdx,
          afterIdx: afterReq.orderIdx,
          valid: beforeReq.orderIdx < afterReq.orderIdx,
        }).toMatchObject({ valid: true });
      }

      // 2. Call counts.
      for (const mc of expected.must_call ?? []) {
        const count = server.stubMatchCounts.get(mc.stub_id) ?? 0;
        if (mc.calls !== undefined) {
          expect({ ctx, stub: mc.stub_id, count }).toEqual({
            ctx,
            stub: mc.stub_id,
            count: mc.calls,
          });
        }
        if (mc.min_calls !== undefined) {
          expect(count).toBeGreaterThanOrEqual(mc.min_calls);
        }
        if (mc.max_calls !== undefined) {
          expect(count).toBeLessThanOrEqual(mc.max_calls);
        }
      }

      // 3. Forbidden calls.
      for (const fc of expected.must_not_call ?? []) {
        const expandedPath = expandTemplateString(fc.path, bindings);
        const hit = server.recordedRequests.find(
          (r) => r.method === fc.method.toUpperCase() && r.path === expandedPath,
        );
        expect({ ctx, forbidden: fc, hit: hit ?? null }).toMatchObject({ hit: null });
      }

      // 4. Header & JSON body invariants.
      for (const inv of expected.header_invariants ?? []) {
        switch (inv.kind) {
          case 'header_equals': {
            const req = nthStubRequest(inv.stub_id, inv.occurrence ?? 1);
            expect(req.headers[inv.header.toLowerCase()]).toBe(
              expandTemplateString(inv.value, bindings),
            );
            break;
          }
          case 'header_present': {
            const req = nthStubRequest(inv.stub_id, inv.occurrence ?? 1);
            const val = req.headers[inv.header.toLowerCase()];
            expect(typeof val === 'string' && val.trim().length > 0).toBe(true);
            break;
          }
          case 'header_absent': {
            const req = nthStubRequest(inv.stub_id, inv.occurrence ?? 1);
            expect(req.headers[inv.header.toLowerCase()]).toBeUndefined();
            break;
          }
          case 'json_field_equals': {
            const req = nthStubRequest(inv.stub_id, inv.occurrence ?? 1);
            const body = JSON.parse(new TextDecoder().decode(req.rawBody)) as unknown;
            const expandedPath = expandTemplateString(inv.path, bindings);
            const expectedVal = expandTemplateValue(inv.value, bindings);
            expect(resolveDottedJsonPath(body, expandedPath)).toEqual(expectedVal);
            break;
          }
          case 'idempotency_key_reused': {
            const r1 = nthStubRequest(inv.first_stub_id, inv.first_occurrence ?? 1);
            const r2 = nthStubRequest(inv.second_stub_id, inv.second_occurrence ?? 1);
            const k1 = r1.headers['idempotency-key'];
            const k2 = r2.headers['idempotency-key'];
            expect(k1).toBeTruthy();
            expect(k2).toBe(k1);
            break;
          }
          case 'idempotency_key_rotated': {
            const r1 = nthStubRequest(inv.first_stub_id, inv.first_occurrence ?? 1);
            const r2 = nthStubRequest(inv.second_stub_id, inv.second_occurrence ?? 1);
            const k1 = r1.headers['idempotency-key'];
            const k2 = r2.headers['idempotency-key'];
            expect(k1).toBeTruthy();
            expect(k2).toBeTruthy();
            expect(k2).not.toBe(k1);
            break;
          }
        }
      }

      const allPending = await durableStore.listPendingChanges();
      const allConflicts = await driveStagingStore.listConflicts();

      // 5. Pending-change outcomes (TypeScript is an `interactive` engine).
      for (const co of expected.change_outcomes ?? []) {
        const expectedStatus = co.status ?? co.engine_class_outcome?.interactive;
        if (!expectedStatus) {
          throw new Error(`${ctx} change_outcome for "${co.change_id}" missing status.`);
        }
        const actualStatus = classifyChangeStatus(co.change_id, allPending);
        expect({ ctx, changeId: co.change_id, status: actualStatus }).toEqual({
          ctx,
          changeId: co.change_id,
          status: expectedStatus,
        });

        const row = allPending.find((r) => r.id === co.change_id);
        if (co.job_id_cleared !== undefined) {
          const payloadRec = row?.payload as Record<string, unknown> | undefined;
          const actualCleared =
            !row || (!payloadRec?.renameJobId && !payloadRec?.moveJobId && !payloadRec?.trashJobId);
          expect({ ctx, changeId: co.change_id, jobIdCleared: actualCleared }).toEqual({
            ctx,
            changeId: co.change_id,
            jobIdCleared: co.job_id_cleared,
          });
        }
        if (co.idempotency_key_rotated !== undefined) {
          const initKey = initialIdempotencyKeys.get(co.change_id);
          let actualRotated: boolean;
          if (row) {
            actualRotated = Boolean(row.idempotencyKey && row.idempotencyKey !== initKey);
          } else {
            const firstReq = initKey
              ? server.recordedRequests.find(
                  (req) =>
                    isMutatingMethod(req.method) && req.headers['idempotency-key'] === initKey,
                )
              : undefined;
            if (!firstReq || !initKey) {
              actualRotated = false;
            } else {
              const firstTusFilename =
                firstReq.path === '/api/v1/uploads'
                  ? parseTusMetadataHeader(firstReq.headers['upload-metadata'] ?? null).filename
                  : undefined;
              actualRotated = server.recordedRequests.some((req) => {
                if (req.orderIdx <= firstReq.orderIdx || !isMutatingMethod(req.method)) {
                  return false;
                }
                const key = req.headers['idempotency-key'];
                if (!key || key === initKey) {
                  return false;
                }
                if (req.method !== firstReq.method || req.path !== firstReq.path) {
                  return false;
                }
                if (firstReq.path === '/api/v1/uploads' && firstTusFilename !== undefined) {
                  return (
                    parseTusMetadataHeader(req.headers['upload-metadata'] ?? null).filename ===
                    firstTusFilename
                  );
                }
                if (firstReq.path === '/api/v1/drive/items/upload') {
                  return (
                    req.query.name === firstReq.query.name &&
                    req.query.parent_id === firstReq.query.parent_id
                  );
                }
                return true;
              });
            }
          }
          expect({ ctx, changeId: co.change_id, rotated: actualRotated }).toEqual({
            ctx,
            changeId: co.change_id,
            rotated: co.idempotency_key_rotated,
          });
        }
      }

      // 6. Sync Conflicts, device attribution, and stranded children.
      if (expected.expect_no_conflicts === true) {
        expect({ ctx, conflicts: allConflicts }).toEqual({ ctx, conflicts: [] });
      }
      for (const ce of expected.conflicts ?? []) {
        const expectedState = ce.state ?? 'staged';
        const nativeTarget = toNativeId(ce.item_id) ?? ce.item_id;
        const matchConflict = (c: DriveConflictSnapshot): boolean => {
          if (c.itemId === nativeTarget || toLogicalId(c.itemId) === ce.item_id) {
            return true;
          }
          const linkedPending = allPending.find((r) => r.id === c.pendingChangeId);
          if (
            linkedPending &&
            (linkedPending.entityId === nativeTarget ||
              toLogicalId(linkedPending.entityId) === ce.item_id)
          ) {
            return true;
          }
          return false;
        };
        const active = allConflicts.find(matchConflict);
        if (expectedState === 'staged') {
          expect(active).toBeDefined();
          expect(active!.conflictKind).toBe(ce.kind);
          if (ce.remote_write_etag !== undefined) {
            expect(active!.serverWriteEtag).toBe(ce.remote_write_etag);
          }
          if (ce.last_modified_device_name !== undefined) {
            expect(active!.serverModifiedDeviceName).toBe(ce.last_modified_device_name);
          }
          if (ce.last_modified_source !== undefined) {
            expect(active!.serverModifiedSource).toBe(ce.last_modified_source);
          }
          if (ce.stranded_children !== undefined) {
            const dependents = listDependentDrivePendingChanges(
              allPending,
              active!.pendingChangeId,
            );
            const actualStranded = new Set(dependents.map((d) => toLogicalId(d.entityId)));
            expect([...actualStranded].sort()).toEqual([...ce.stranded_children].sort());
          }
        } else if (expectedState === 'resolved') {
          expect(active).toBeUndefined();
          expect({
            ctx,
            itemId: ce.item_id,
            kind: ce.kind,
            resolved: resolvedConflicts.has(`${ce.item_id}::${ce.kind}`),
          }).toMatchObject({ resolved: true });
        } else if (expectedState === 'absent') {
          expect(active).toBeUndefined();
        }
      }

      // 7. Active Share Link holds.
      const activeShareHolds = allPending.filter(isHeldDriveTrashShareItem);
      for (const holdExp of expected.share_link_holds ?? []) {
        const nativeTarget = toNativeId(holdExp.item_id) ?? holdExp.item_id;
        const active = activeShareHolds.find(
          (r) => r.entityId === nativeTarget || toLogicalId(r.entityId) === holdExp.item_id,
        );
        switch (holdExp.state) {
          case 'held':
            expect(active).toBeDefined();
            if (holdExp.active_share_count !== undefined) {
              const payload = active!.payload as DriveItemTrashPayload;
              expect(payload.observedActiveShareCount).toBe(holdExp.active_share_count);
            }
            break;
          case 'confirmed_revoked':
            expect(active).toBeUndefined();
            expect(confirmedHoldItemIds.has(holdExp.item_id)).toBe(true);
            break;
          case 'cancelled_kept':
            expect(active).toBeUndefined();
            expect(cancelledHoldItemIds.has(holdExp.item_id)).toBe(true);
            break;
          case 'absent':
            expect(active).toBeUndefined();
            break;
        }
      }

      // 8. Final local item metadata, temp-ID mappings, write_etag, and uploaded bytes.
      for (const fi of expected.final_items ?? []) {
        let resolvedServerId = fi.server_id ?? null;
        if (fi.logical_id) {
          const nativeId = logicalToNative.get(fi.logical_id);
          expect(nativeId).toBeDefined();
          const mapped = await driveStagingStore.resolveServerId(nativeId!);
          if (fi.server_id) {
            expect(mapped).toBe(fi.server_id);
          }
          resolvedServerId = resolvedServerId ?? mapped;
        }
        if (fi.conflict_copy_of) {
          const localCopyIds = conflictCopyLocalIdsByOrigin.get(fi.conflict_copy_of) ?? [];
          const resolvedCopies: string[] = [];
          for (const localCopyId of localCopyIds) {
            const mappedCopy = await driveStagingStore.resolveServerId(localCopyId);
            if (mappedCopy) {
              resolvedCopies.push(mappedCopy);
            }
          }
          expect(resolvedCopies.length).toBeGreaterThan(0);
          if (resolvedServerId) {
            expect(resolvedCopies).toContain(resolvedServerId);
          } else {
            resolvedServerId = resolvedCopies[0] ?? null;
          }
        }
        expect(resolvedServerId).toBeTruthy();
        const sid = resolvedServerId!;

        if (fi.trashed === true) {
          expect(trashedServerIds.has(sid)).toBe(true);
          continue;
        }
        if (fi.trashed === false) {
          expect(trashedServerIds.has(sid)).toBe(false);
        }

        const link =
          (await driveStagingStore.getLinkByServerId(sid)) ??
          (await driveStagingStore.getLink(sid));
        const needsLink =
          fi.parent_id !== undefined ||
          fi.name !== undefined ||
          fi.kind !== undefined ||
          fi.write_etag !== undefined ||
          fi.content_sha256 !== undefined;
        if (needsLink) {
          expect(link).not.toBeNull();
          if (fi.parent_id !== undefined) {
            expect(link!.parentId).toBe(fi.parent_id);
          }
          if (fi.name !== undefined) {
            expect(link!.name).toBe(fi.name);
          }
          if (fi.kind !== undefined) {
            expect(link!.kind).toBe(fi.kind);
          }
          if (fi.write_etag !== undefined) {
            expect(link!.writeEtag).toBe(fi.write_etag);
          }
          if (fi.content_sha256 !== undefined) {
            expect(link!.contentSha256).toBe(fi.content_sha256);
            if (server.wasUploaded(sid)) {
              const uploaded = server.getUploadedBytes(sid);
              expect(uploaded).not.toBeNull();
              expect(sha256HexBytes(uploaded!)).toBe(fi.content_sha256);
            }
            const restored = restoredBytesByServerId.get(sid) ?? null;
            if (restored !== null) {
              expect(sha256HexBytes(restored)).toBe(fi.content_sha256);
            }
          }
        }
        if (fi.content_utf8 !== undefined) {
          const uploaded = server.getUploadedBytes(sid);
          const restored = restoredBytesByServerId.get(sid) ?? null;
          expect(uploaded !== null || restored !== null).toBe(true);
          if (uploaded !== null) {
            expect(new TextDecoder().decode(uploaded)).toBe(fi.content_utf8);
          }
          if (restored !== null) {
            expect(new TextDecoder().decode(restored)).toBe(fi.content_utf8);
          }
        }
      }

      // 9. Instance reachability.
      if (expected.instance_reachable !== undefined) {
        const reachState = reachability.getState();
        const actualReachable =
          reachState.status !== 'offline' && reachState.status !== 'reconnecting';
        expect({ ctx, reachState, actualReachable }).toMatchObject({
          actualReachable: expected.instance_reachable,
        });
      }
    }

    const actions: readonly VectorAction[] = vector.actions ?? [{ type: 'drain_until_quiescent' }];

    for (let i = 0; i < actions.length; i += 1) {
      const action = actions[i]!;
      switch (action.type) {
        case 'drain_until_quiescent':
          await drainUntilQuiescent(action.max_passes ?? DEFAULT_MAX_DRAIN_PASSES);
          if (action.expect) {
            await assertExpected(action.expect, `action[${i}]:drain_until_quiescent`);
          }
          break;

        case 'confirm_share_link_hold': {
          const nativeTarget = toNativeId(action.item_id) ?? action.item_id;
          const items = await durableStore.listPendingChanges();
          const held = items.find(
            (r) =>
              isHeldDriveTrashShareItem(r) &&
              (r.entityId === nativeTarget || toLogicalId(r.entityId) === action.item_id),
          );
          if (!held) {
            throw new Error(
              `[${vectorId}] confirm_share_link_hold could not find held Trash for "${action.item_id}".`,
            );
          }
          confirmedHoldItemIds.add(action.item_id);
          await confirmDriveTrashRevokesShares(engine, held.id);
          break;
        }

        case 'cancel_share_link_hold': {
          const nativeTarget = toNativeId(action.item_id) ?? action.item_id;
          const items = await durableStore.listPendingChanges();
          const held = items.find(
            (r) =>
              isHeldDriveTrashShareItem(r) &&
              (r.entityId === nativeTarget || toLogicalId(r.entityId) === action.item_id),
          );
          if (!held) {
            throw new Error(
              `[${vectorId}] cancel_share_link_hold could not find held Trash for "${action.item_id}".`,
            );
          }
          cancelledHoldItemIds.add(action.item_id);
          discardedChangeIds.add(held.id);
          await engine.discardItem(held.id);
          break;
        }

        case 'upgrade_capabilities': {
          capabilities = action.capabilities;
          if (canQueueOfflineDriveStructuralMutation(capabilities)) {
            const items = await durableStore.listPendingChanges();
            for (const row of items) {
              if (
                row.status === 'waiting_user' &&
                row.lastErrorCode ===
                  DRIVE_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_MUTATION_PRECONDITIONS
              ) {
                await engine.retryItem(row.id);
              }
            }
          }
          break;
        }

        case 'resolve_conflict': {
          const nativeTarget = toNativeId(action.item_id) ?? action.item_id;
          const allPendingBefore = await durableStore.listPendingChanges();
          const allConflicts = await driveStagingStore.listConflicts();
          const conflict = allConflicts.find((c) => {
            if (c.itemId === nativeTarget || toLogicalId(c.itemId) === action.item_id) {
              return true;
            }
            const linkedPending = allPendingBefore.find((r) => r.id === c.pendingChangeId);
            return Boolean(
              linkedPending &&
              (linkedPending.entityId === nativeTarget ||
                toLogicalId(linkedPending.entityId) === action.item_id),
            );
          });
          if (!conflict) {
            throw new Error(
              `[${vectorId}] resolve_conflict: no active conflict for "${action.item_id}".`,
            );
          }
          const effectiveDeviceName =
            action.device_name !== undefined ? action.device_name : deviceName;

          if (action.resolution === 'keep_mine') {
            const updated = await resolveDriveConflictKeepMine(
              engine,
              driveStagingStore,
              conflict.pendingChangeId,
            );
            expect(updated).not.toBeNull();
            resolvedConflicts.add(`${action.item_id}::${conflict.conflictKind}`);
          } else if (action.resolution === 'keep_server') {
            let restoredBytes: Uint8Array | null = null;
            if (conflict.serverRelPath) {
              const fullServerPath = joinStoragePath(pendingUploadsDir, conflict.serverRelPath);
              restoredBytes = await binaryFiles.readBytes(fullServerPath);
            } else if (conflict.serverContentText !== null) {
              restoredBytes = new TextEncoder().encode(conflict.serverContentText);
            }
            const beforeIds = new Set(allPendingBefore.map((r) => r.id));
            const kept = await resolveDriveConflictKeepServer(
              engine,
              driveStagingStore,
              conflict.pendingChangeId,
              {
                binaryFiles,
                filesystem,
                pendingUploadsDir,
              },
            );
            expect(kept).not.toBeNull();
            if (restoredBytes) {
              restoredBytesByServerId.set(kept!.itemId, restoredBytes);
            }
            const afterIds = new Set((await durableStore.listPendingChanges()).map((r) => r.id));
            for (const id of beforeIds) {
              if (!afterIds.has(id)) {
                discardedChangeIds.add(id);
              }
            }
            resolvedConflicts.add(`${action.item_id}::${conflict.conflictKind}`);
          } else if (action.resolution === 'keep_both') {
            const beforeIds = new Set(allPendingBefore.map((r) => r.id));
            const result = await resolveDriveConflictKeepBoth(
              engine,
              driveStagingStore,
              conflict.pendingChangeId,
              {
                durableStore,
                localDeviceName: effectiveDeviceName,
                nowIso: detClock.clock.nowIso(),
                binaryFiles,
                filesystem,
                pendingUploadsDir,
              },
            );
            expect(result).not.toBeNull();
            const afterIds = new Set((await durableStore.listPendingChanges()).map((r) => r.id));
            const replacedIds: string[] = [];
            for (const id of beforeIds) {
              if (!afterIds.has(id)) {
                replacedIds.push(id);
              }
            }
            if (replacedIds.length > 0) {
              const existing =
                foldedChangeIdsByReplacementId.get(result!.replacementRecord.id) ?? [];
              foldedChangeIdsByReplacementId.set(result!.replacementRecord.id, [
                ...existing,
                ...replacedIds,
              ]);
              const originCopies = conflictCopyLocalIdsByOrigin.get(action.item_id) ?? [];
              originCopies.push(result!.replacementRecord.entityId);
              conflictCopyLocalIdsByOrigin.set(action.item_id, originCopies);
            }
            resolvedConflicts.add(`${action.item_id}::${conflict.conflictKind}`);
          }
          break;
        }
      }
    }

    // Final expectations & invariants.
    await assertExpected(vector.expected, 'final');

    // Non-revoked 401 must never trigger terminal auth revocation wipe.
    expect(terminalRevokedCalled).toBe(false);

    // Job min_job_lookups enforcement.
    for (const jt of vector.scripted_server.job_transitions ?? []) {
      if (jt.min_job_lookups !== undefined) {
        expect(server.getJobLookupCount(jt.job_id)).toBeGreaterThanOrEqual(jt.min_job_lookups);
      }
    }

    // Zero unmatched mutating requests.
    expect(server.unmatchedMutations).toEqual([]);
  } finally {
    await engine.stop();
    reachability.dispose();
    await cacheStore.close();
    await durableStore.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// -----------------------------------------------------------------------------
// Auto-discovery & test registration
// -----------------------------------------------------------------------------

const VECTORS_DIR = path.resolve(__dirname, '../../../testdata/drive-offline-contract/vectors');

function discoverContractVectors(): readonly ContractVector[] {
  const files = readdirSync(VECTORS_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort();
  if (files.length === 0) {
    throw new Error(`Offline Drive contract vector catalog at ${VECTORS_DIR} is empty.`);
  }
  return files.map((file) => {
    const fullPath = path.join(VECTORS_DIR, file);
    const parsed = JSON.parse(readFileSync(fullPath, 'utf8')) as ContractVector;
    // Fail loudly on any unknown tier across the entire catalog.
    classifyContractVectorTier(parsed.metadata.tier);
    const expectedStem = file.replace(/\.json$/, '');
    if (parsed.metadata.id !== expectedStem) {
      throw new Error(
        `Vector "${file}" metadata.id "${parsed.metadata.id}" does not match filename stem "${expectedStem}".`,
      );
    }
    return parsed;
  });
}

const ALL_VECTORS = discoverContractVectors();

describe('Offline Drive JSON contract vectors (Spec #1597 / Ticket #1618)', () => {
  it('auto-discovers a non-empty catalog, rejects unknown tiers, and covers 100% of all 25 vectors across all four conformance tiers with zero skips', () => {
    expect(ALL_VECTORS.length).toBeGreaterThan(0);

    const coreReplay = ALL_VECTORS.filter((v) => v.metadata.tier === 'core_replay');
    const tusWire = ALL_VECTORS.filter((v) => v.metadata.tier === 'tus_wire');
    const conflictResolution = ALL_VECTORS.filter((v) => v.metadata.tier === 'conflict_resolution');
    const mobileCapGate = ALL_VECTORS.filter((v) => v.metadata.tier === 'mobile_capability_gate');

    expect(coreReplay).toHaveLength(19);
    expect(tusWire).toHaveLength(1);
    expect(conflictResolution).toHaveLength(4);
    expect(mobileCapGate).toHaveLength(1);
    expect(ALL_VECTORS).toHaveLength(25);

    expect(() => classifyContractVectorTier('unknown_future_tier')).toThrow(
      /Unknown offline Drive contract vector tier/,
    );
  });

  for (const vector of ALL_VECTORS) {
    it(`[${vector.metadata.tier}] ${vector.metadata.id}`, async () => {
      await runContractVector(vector);
    });
  }
});
