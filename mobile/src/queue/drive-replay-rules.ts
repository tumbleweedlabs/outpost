import { newIdempotencyKey } from '@outpost/api-client';

import {
  MOBILE_CAPABILITIES,
  formatCapabilityGateMessage,
  hasCapability,
  type CapabilitySource,
} from '../auth/capabilities';
import { sha256Hex, sha256HexBytes } from '../core/sha256';
import type { DriveItem } from '../drive';
import type { CacheStore } from '../storage/cache-db';
import type { DurableStore, PendingChangeRecord } from '../storage/durable-db';
import {
  createDurableDriveStagingStore,
  type DriveConflictKind,
  type DriveConflictSnapshot,
  type DriveLastModifiedSource,
  type DurableDriveStagingStore,
} from '../storage/durable-drive-staging';
import { joinStoragePath } from '../storage/paths';
import type { BinaryFileStore, StorageFilesystem } from '../storage/types';
import type { FenceToken } from '../stores/core';
import {
  isCompleteDriveItem,
  readDriveParentIdFromStore,
  readDriveParentMapFromStore,
  type DriveReadThroughStore,
} from '../stores/drive';
import type { PendingChangesEngine } from './engine';
import { classifyHttpReplayResponse } from './registry';
import type {
  PendingActionReplayRule,
  PendingChangesRegistry,
  PendingReplayContext,
  PendingReplayOutcome,
} from './types';

/**
 * Written replay rules for unified offline Drive mutations (ADR-0036, ADR-0038, ADR-0039):
 *
 * - Queues offline file creates, file edits, folder creates, renames, moves, and
 *   Trash-only deletes (`POST /api/v1/drive/trash`, never permanent purge).
 * - Replays in causal dependency order: parent folder creates before children,
 *   waiting on S3 `202 Accepted` `job_id`s before dependent steps run, chaining each
 *   completed step's `write_etag` into subsequent queued mutations on that item, and
 *   never blocking independent folders/subtrees behind one conflicted item.
 * - Preserves `POST /api/v1/drive/trash/impact` active Share Link holds on reconnect.
 * - On `412 version_conflict` / `409` collision / `404` edit-vs-remote-delete,
 *   compares `content_sha256` (or remote bytes when absent) to self-heal identical
 *   edits, and stages genuine conflicts in `drive_conflicts` with timestamps and
 *   device attribution (`last_modified_device_name` / `last_modified_source`) for
 *   first-class Keep mine / Keep the server's / Keep both resolution.
 * - Gates structural offline mutations (rename, move, Trash) on the named
 *   `drive_mutation_preconditions` capability against older Outpost Instances (ADR-0037).
 */

export const DRIVE_JOB_POLL_MS = 1_000;
/** Backwards-compatible alias for the S3 Drive job poll interval. */
export const DRIVE_TRASH_JOB_POLL_MS = DRIVE_JOB_POLL_MS;
export const DRIVE_DEFAULT_SIMPLE_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
export const DRIVE_DEFAULT_TUS_CHUNK_BYTES = 4 * 1024 * 1024;
export const DRIVE_CONFLICT_TEXT_PREVIEW_MAX_BYTES = 512 * 1024;
export const DRIVE_MAX_CONFLICT_COPY_ATTEMPTS = 100;

export const LOCAL_DRIVE_ID_PREFIX = 'local_drv_';
export const LOCAL_DRIVE_FOLDER_ID_PREFIX = 'local_drv_fld_';
export const LOCAL_DRIVE_FILE_ID_PREFIX = 'local_drv_file_';

export const DRIVE_PENDING_ACTIONS = {
  FOLDER_CREATE: 'drive.folder.create',
  FILE_CREATE: 'drive.file.create',
  FILE_EDIT: 'drive.file.edit',
  ITEM_RENAME: 'drive.item.rename',
  ITEM_MOVE: 'drive.item.move',
  ITEM_TRASH: 'drive.item.trash',
} as const;

export type DrivePendingAction = (typeof DRIVE_PENDING_ACTIONS)[keyof typeof DRIVE_PENDING_ACTIONS];

/**
 * Drive actions that stay strictly online-only (never queued in Pending Changes).
 * Permanent Trash purge is explicitly excluded from offline writes (ADR-0039).
 */
export const ONLINE_ONLY_DRIVE_ACTIONS: readonly string[] = [
  'drive.trash.delete_forever',
  'drive.trash.empty',
  'drive.trash.restore',
  'drive.item.copy',
] as const;

const ONLINE_ONLY_DRIVE_ACTION_SET: ReadonlySet<string> = new Set(ONLINE_ONLY_DRIVE_ACTIONS);

export const DRIVE_QUEUE_ERROR_CODES = {
  DELETE_ACTIVE_SHARE_HOLD: 'drive_delete_active_share_hold',
  DELETE_JOB_PENDING: 'drive_delete_job_pending',
  DELETE_JOB_FAILED: 'drive_delete_job_failed',
  JOB_PENDING: 'drive_job_pending',
  JOB_FAILED: 'drive_job_failed',
  INVALID_DRIVE_RESPONSE: 'invalid_drive_response',
  PARENT_NOT_CREATED: 'drive_parent_not_created',
  ITEM_NOT_CREATED: 'drive_item_not_created',
  STAGED_FILE_MISSING: 'drive_staged_file_missing',
  VERSION_CONFLICT: 'drive_version_conflict',
  EDIT_VS_REMOTE_DELETE: 'drive_edit_vs_remote_delete',
  NAME_COLLISION: 'drive_name_collision',
  MOVE_CONFLICT: 'drive_move_conflict',
  TRASH_CONFLICT: 'drive_trash_conflict',
  CAPABILITY_REQUIRED_MUTATION_PRECONDITIONS: `capability_required:${MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS}`,
} as const;

export class OnlineOnlyDriveActionError extends Error {
  readonly action: string;

  constructor(action: string) {
    super(`Drive action "${action}" requires a connection and cannot be queued offline.`);
    this.name = 'OnlineOnlyDriveActionError';
    this.action = action;
  }
}

export class DriveTrashShareWarningRequiredError extends Error {
  readonly activeShareCount: number;

  constructor(activeShareCount: number) {
    super(
      `Moving this item to Trash revokes ${activeShareCount} active Share Link${
        activeShareCount === 1 ? '' : 's'
      }. Confirm with the User before queueing.`,
    );
    this.name = 'DriveTrashShareWarningRequiredError';
    this.activeShareCount = activeShareCount;
  }
}

export class DriveCapabilityRequiredError extends Error {
  readonly capability: string;

  constructor(capability: string = MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS) {
    super(formatCapabilityGateMessage(capability));
    this.name = 'DriveCapabilityRequiredError';
    this.capability = capability;
  }
}

export function isOnlineOnlyDriveAction(action: string): boolean {
  return ONLINE_ONLY_DRIVE_ACTION_SET.has(action.trim());
}

export function assertDriveActionQueueable(action: string): void {
  if (isOnlineOnlyDriveAction(action)) {
    throw new OnlineOnlyDriveActionError(action.trim());
  }
}

export function isLocalDriveId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.trim().startsWith(LOCAL_DRIVE_ID_PREFIX);
}

export function newLocalDriveFolderId(): string {
  return `${LOCAL_DRIVE_FOLDER_ID_PREFIX}${newIdempotencyKey()}`;
}

export function newLocalDriveFileId(): string {
  return `${LOCAL_DRIVE_FILE_ID_PREFIX}${newIdempotencyKey()}`;
}

export function driveItemQueueKey(itemId: string): string {
  return `drive:${itemId}`;
}

export function driveTrashNeedsShareWarning(
  knownActiveShareCount: number | null | undefined,
): boolean {
  return (knownActiveShareCount ?? 0) > 0;
}

/**
 * Returns `true` when the connected Outpost Instance advertises
 * `drive_mutation_preconditions` (ADR-0037, ADR-0039) so offline structural
 * Drive mutations (rename, move, Trash delete) can safely carry `If-Match` /
 * `expected_write_etag` and `Idempotency-Key`.
 */
export function canQueueOfflineDriveStructuralMutation(capabilities: CapabilitySource): boolean {
  return hasCapability(capabilities, MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS);
}

export function getDriveMutationPreconditionsNotice(): string {
  return formatCapabilityGateMessage(MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS);
}

const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return '';
  }
  if (utf8ByteLength(value) <= maxBytes) {
    return value;
  }
  let out = '';
  let used = 0;
  for (const ch of value) {
    const chBytes = utf8ByteLength(ch);
    if (used + chBytes > maxBytes) {
      break;
    }
    out += ch;
    used += chBytes;
  }
  return out;
}

function sanitizeConflictDeviceName(raw: string | null | undefined): string {
  const input = (raw ?? '').trim();
  let out = '';
  let outBytes = 0;
  let prevSpace = false;
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0;
    const isControl = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    const safe =
      isControl ||
      ch === '/' ||
      ch === '\\' ||
      ch === ':' ||
      ch === '*' ||
      ch === '?' ||
      ch === '"' ||
      ch === '<' ||
      ch === '>' ||
      ch === '|'
        ? ' '
        : ch;
    if (/\s/.test(safe) && safe !== '\uFEFF') {
      if (!prevSpace && out.length > 0) {
        out += ' ';
        outBytes += 1;
        prevSpace = true;
      }
    } else {
      out += safe;
      outBytes += utf8ByteLength(safe);
      prevSpace = false;
    }
    if (outBytes >= 64) {
      break;
    }
  }
  const trimmed = out.trim();
  return trimmed.length > 0 ? trimmed : 'This device';
}

/**
 * Formats the canonical ADR-0039 conflict copy name for **Keep both**, matching
 * Rust `format_conflict_copy_name`:
 * `<name> (Conflict from <device> <YYYY-MM-DD>).<ext>` (with `"This device"`
 * fallback casing, optional ` (2)`–` (100)` collision suffixes for `attempt >= 1`,
 * and UTF-8-safe 255-byte clamping preserving the file extension; empty names
 * fall back defensively to `"Untitled"`).
 */
export function formatDriveConflictCopyName(
  itemName: string,
  deviceName?: string | null,
  isoTimestamp?: string | null,
  attempt: number = 0,
): string {
  const cleanName = itemName.trim() || 'Untitled';
  const sanitizedDevice = sanitizeConflictDeviceName(deviceName);
  const parsed = isoTimestamp ? new Date(isoTimestamp) : new Date();
  const datePart = Number.isNaN(parsed.getTime())
    ? new Date().toISOString().slice(0, 10)
    : parsed.toISOString().slice(0, 10);
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const suffix =
    safeAttempt === 0
      ? ` (Conflict from ${sanitizedDevice} ${datePart})`
      : ` (Conflict from ${sanitizedDevice} ${datePart}) (${safeAttempt + 1})`;

  const dot = cleanName.lastIndexOf('.');
  const hasExt = dot > 0 && dot < cleanName.length - 1;
  const rawStem = hasExt ? cleanName.slice(0, dot) : cleanName;
  const rawExt = hasExt ? cleanName.slice(dot) : '';

  const suffixBytes = utf8ByteLength(suffix);
  const rawExtBytes = utf8ByteLength(rawExt);
  const ext = rawExtBytes + suffixBytes >= 255 ? '' : rawExt;
  const stem = ext === '' ? cleanName : rawStem;
  const maxStemBytes = Math.max(0, 255 - suffixBytes - utf8ByteLength(ext));
  const truncatedStem = truncateUtf8Bytes(stem, maxStemBytes);
  return `${truncatedStem}${suffix}${ext}`;
}

const SOURCE_LABELS: Readonly<Record<DriveLastModifiedSource, string>> = {
  drive: 'Outpost Drive',
  mobile: 'Outpost Mobile',
  desktop: 'Outpost Desktop',
  web: 'Web',
  mcp: 'MCP client',
  server: 'Outpost server',
  external: 'External change',
};

/**
 * Formats a concise, human-readable attribution label from server
 * `last_modified_device_name` and `last_modified_source`.
 */
export function formatDriveAttributionLabel(
  deviceName: string | null | undefined,
  source: DriveLastModifiedSource | null | undefined,
): string {
  const cleanDevice = deviceName?.trim() ?? '';
  const sourceLabel = source ? SOURCE_LABELS[source] : null;
  if (cleanDevice && sourceLabel) {
    if (cleanDevice.toLowerCase() === sourceLabel.toLowerCase()) {
      return cleanDevice;
    }
    return `${cleanDevice} (${sourceLabel})`;
  }
  if (cleanDevice) {
    return cleanDevice;
  }
  if (sourceLabel) {
    return sourceLabel;
  }
  return 'Another device';
}

// -----------------------------------------------------------------------------
// Payloads
// -----------------------------------------------------------------------------

export interface DriveConflictCopyMetadata {
  readonly baseName: string;
  readonly deviceName: string;
  readonly dateIso: string;
  readonly attempt: number;
}

export interface DriveFolderCreatePayload {
  readonly localFolderId: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly localModifiedAt: string;
  readonly localDeviceName?: string | null;
  readonly reuseExisting?: boolean;
  readonly conflictCopyRename?: boolean;
  readonly conflictCopy?: DriveConflictCopyMetadata;
}

export interface DriveFileCreatePayload {
  readonly localItemId: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly mimeType?: string | null;
  readonly byteSize: number;
  readonly contentSha256: string;
  /** Durable path relative to `pendingUploadsDir` (or absolute path inside durable files). */
  readonly localRelPath?: string | null;
  /** UTF-8 text payload for inline creates (e.g. `.md` / `.txt` files). */
  readonly inlineTextContent?: string | null;
  readonly localModifiedAt: string;
  readonly localDeviceName?: string | null;
  readonly collisionPolicy?: 'create_only' | 'replace' | 'keep_both';
  readonly tusUploadUrl?: string | null;
  readonly forceOverwrite?: boolean;
  readonly conflictCopy?: DriveConflictCopyMetadata;
}

export interface DriveFileEditPayload {
  readonly itemId: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly mimeType?: string | null;
  readonly byteSize: number;
  readonly contentSha256: string;
  readonly localRelPath?: string | null;
  readonly inlineTextContent?: string | null;
  readonly baseWriteEtag?: string | null;
  /** Optional SHA-256 of the file content before this edit (recovers Local Disk path-ETag shifts). */
  readonly baseContentSha256?: string | null;
  readonly localModifiedAt: string;
  readonly localDeviceName?: string | null;
  readonly tusUploadUrl?: string | null;
  readonly forceOverwrite?: boolean;
  /** Set by Keep mine on `edit_vs_remote_delete` so the edit recreates the file. */
  readonly recreateIfDeleted?: boolean;
  readonly pathEtagRecovered?: boolean;
}

export interface DriveItemRenamePayload {
  readonly itemId: string;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly previousName: string;
  readonly parentId?: string | null;
  readonly expectedWriteEtag?: string | null;
  readonly baseContentSha256?: string | null;
  readonly localModifiedAt: string;
  readonly localDeviceName?: string | null;
  readonly renameJobId?: string;
  readonly jobMissingRetries?: number;
  readonly forceOverwrite?: boolean;
  readonly pathEtagRecovered?: boolean;
  readonly conflictCopy?: DriveConflictCopyMetadata;
}

export interface DriveItemMovePayload {
  readonly itemId: string;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly sourceParentId?: string | null;
  readonly destinationId: string | null;
  readonly expectedWriteEtag?: string | null;
  readonly baseContentSha256?: string | null;
  readonly localModifiedAt: string;
  readonly localDeviceName?: string | null;
  readonly moveJobId?: string;
  readonly jobMissingRetries?: number;
  readonly forceOverwrite?: boolean;
  readonly pathEtagRecovered?: boolean;
  readonly conflictCopy?: DriveConflictCopyMetadata;
  readonly conflictRenamePending?: boolean;
  readonly conflictRenameJobId?: string;
}

export interface DriveItemTrashPayload {
  readonly itemId: string;
  readonly name: string;
  readonly kind: 'file' | 'folder';
  readonly parentId?: string | null;
  /** Active Share Links the User already confirmed revoking when deleting offline. */
  readonly confirmedActiveShareCount: number;
  /** Active Share Links the server reported when the delete was held on reconnect. */
  readonly observedActiveShareCount?: number;
  /** Optional strong `write_etag` precondition checked by `POST /api/v1/drive/trash`. */
  readonly expectedWriteEtag?: string | null;
  readonly baseContentSha256?: string | null;
  readonly localModifiedAt?: string;
  readonly localDeviceName?: string | null;
  readonly forceOverwrite?: boolean;
  readonly pathEtagRecovered?: boolean;
  /** Durable S3 job ID from a `202 Accepted` Trash response, polled until it finishes. */
  readonly trashJobId?: string;
  readonly jobMissingRetries?: number;
}

export interface DriveReplayUploadLimits {
  readonly maxSimpleUploadBytes?: number | null;
  readonly tusChunkBytes?: number | null;
}

/**
 * Normalized cache-projection directive emitted by every Drive Pending Changes
 * replay rule upon server acceptance so `onSuccessCache` routes all bulk + FTS5
 * cache maintenance strictly through `stores.drive`.
 */
export type DriveReplayCacheProjectionDirective =
  | {
      readonly kind: 'item';
      readonly item: DriveItem;
      readonly fenceToken: FenceToken;
      readonly expectedGeneration: number;
      /** Known affected parent/destination folder IDs (`null` = Drive root; omit when unknown). */
      readonly affectedParentIds?: readonly (string | null)[];
    }
  | {
      readonly kind: 'refetch';
      readonly serverId: string;
      readonly isFolder?: boolean;
      readonly fenceToken: FenceToken;
      readonly expectedGeneration: number;
      /** Known affected parent/destination folder IDs (`null` = Drive root; omit when unknown). */
      readonly affectedParentIds?: readonly (string | null)[];
    }
  | {
      readonly kind: 'evicted';
      readonly ids: readonly string[];
      readonly fenceToken?: FenceToken;
      readonly expectedGeneration?: number;
      /** Known affected parent folder IDs (`null` = Drive root; omit when unknown). */
      readonly affectedParentIds?: readonly (string | null)[];
    };

export interface DriveReplayRulesDeps {
  readonly durableStore: DurableStore;
  /**
   * Optional cache store (`cache.db`); retained alongside `driveStore` for compatibility
   * (and fallback when `driveStore` is omitted).
   */
  readonly cacheStore?: CacheStore;
  /**
   * Optional Drive read-through store (`stores.drive`) used for two-table
   * (`drive_cached_items` + `drive_search_items`) folder ancestry and normalized
   * post-replay cache projections. Headless background wakes omit `driveStore`
   * (never opening `cache.db`) and converge via the subsequent periodic read
   * prefetch or foreground delta sync.
   */
  readonly driveStore?: DriveReadThroughStore;
  /** Optional staging store (defaults to a store opened over `durableStore`). */
  readonly driveStagingStore?: DurableDriveStagingStore;
  /** Optional capability source used to gate structural mutations on older Instances (ADR-0037). */
  readonly getCapabilities?: () => CapabilitySource;
  /**
   * Optional predicate indicating whether server capabilities have been loaded yet.
   * When `false`, structural mutations retry briefly instead of parking in `waiting_user`
   * during cold start before `/api/v1/meta` or `/api/v1/me/capabilities` finishes.
   */
  readonly isCapabilitiesLoaded?: () => boolean;
  /** Optional binary file store for reading staged offline payloads & saving server conflict copies. */
  readonly binaryFiles?: BinaryFileStore;
  /** Optional filesystem for ensuring/removing staging directories. */
  readonly filesystem?: StorageFilesystem;
  /** Backup-excluded durable directory for staged offline uploads and conflict copies. */
  readonly pendingUploadsDir?: string;
  /** Max simple-upload payload size before switching to `tus` v1.0 (default 5 MiB). */
  readonly maxSimpleUploadBytes?: number;
  /** Chunk size for `tus` v1.0 uploads (default 4 MiB). */
  readonly tusChunkBytes?: number;
  /** Dynamic server-advertised upload limits (overrides static `maxSimpleUploadBytes` / `tusChunkBytes`). */
  readonly getUploadLimits?: () => DriveReplayUploadLimits | null | undefined;
  /** Optional current device name stamped onto conflict copies & local conflict versions. */
  readonly getLocalDeviceName?: () => string | null | undefined;
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

const NOT_FOUND_STATUSES = new Set([404, 410]);
const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractExplicitParentId(raw: unknown): string | null | undefined {
  const rec = asRecord(raw);
  if (!rec || !Object.prototype.hasOwnProperty.call(rec, 'parent_id')) {
    return undefined;
  }
  if (rec.parent_id === null) {
    return null;
  }
  if (typeof rec.parent_id === 'string') {
    return rec.parent_id.trim() || null;
  }
  return undefined;
}

function canonicalDrivePath(raw: string | null | undefined): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.trim().replace(/^\/+/u, '').replace(/\/+$/u, '');
}

function dedupeDriveReplayIds(ids: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (!clean || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function isDriveReplayCacheProjectionDirective(
  value: unknown,
): value is DriveReplayCacheProjectionDirective {
  const rec = asRecord(value);
  if (!rec) {
    return false;
  }
  if (rec.kind === 'item') {
    return (
      typeof rec.fenceToken === 'number' &&
      Number.isFinite(rec.fenceToken) &&
      typeof rec.expectedGeneration === 'number' &&
      Number.isFinite(rec.expectedGeneration)
    );
  }
  if (rec.kind === 'refetch') {
    return (
      typeof rec.serverId === 'string' &&
      rec.serverId.trim().length > 0 &&
      typeof rec.fenceToken === 'number' &&
      Number.isFinite(rec.fenceToken) &&
      typeof rec.expectedGeneration === 'number' &&
      Number.isFinite(rec.expectedGeneration)
    );
  }
  if (rec.kind === 'evicted') {
    return Array.isArray(rec.ids);
  }
  return false;
}

function isStrongETag(value: string | null | undefined): value is string {
  if (!value) {
    return false;
  }
  const trimmed = value.trim();
  return (
    trimmed.length >= 3 &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"') &&
    !trimmed.startsWith('W/')
  );
}

function encodeBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_CHARS[(triple >> 18) & 63]!;
    out += BASE64_CHARS[(triple >> 12) & 63]!;
    out += has1 ? BASE64_CHARS[(triple >> 6) & 63]! : '=';
    out += has2 ? BASE64_CHARS[triple & 63]! : '=';
  }
  return out;
}

function buildTusUploadMetadata(
  fields: Readonly<Record<string, string | null | undefined>>,
): string {
  const entries: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null && value !== undefined && value.length > 0) {
      entries.push(`${key} ${encodeBase64Utf8(value)}`);
    }
  }
  return entries.join(',');
}

function isLikelyTextMimeOrName(mimeType: string | null | undefined, fileName: string): boolean {
  const mime = (mimeType ?? '').trim().toLowerCase();
  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/javascript' ||
    mime === 'application/x-yaml' ||
    mime === 'application/yaml'
  ) {
    return true;
  }
  const lower = fileName.trim().toLowerCase();
  return /\.(md|markdown|txt|csv|tsv|json|ya?ml|toml|xml|html?|css|js|ts|tsx|jsx|go|rs|py|sh|ini|cfg|log)$/.test(
    lower,
  );
}

function decodeUtf8IfPreviewable(
  bytes: Uint8Array,
  mimeType: string | null | undefined,
  fileName: string,
): string | null {
  if (bytes.byteLength > DRIVE_CONFLICT_TEXT_PREVIEW_MAX_BYTES) {
    return null;
  }
  if (!isLikelyTextMimeOrName(mimeType, fileName)) {
    return null;
  }
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

function replaceAsciiControlChars(value: string, replacement: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    out += value.charCodeAt(i) <= 0x1f ? replacement : value[i];
  }
  return out;
}

function sanitizeFileSegment(raw: string): string {
  const cleaned = replaceAsciiControlChars(raw.trim(), '_')
    .replace(/[/\\:*?"<>|]/g, '_')
    .replace(/^\.+/, '');
  // Clamp by UTF-8 bytes (not UTF-16 code units) so prefixed/atomic temp filenames
  // (`<uuid>-<segment>.<uuid>.tmp` / `server-<segment>.<uuid>.tmp`) never exceed
  // Linux/Android's 255-byte NAME_MAX on multi-byte CJK or emoji filenames.
  return truncateUtf8Bytes(cleaned, 120) || 'file';
}

interface RemoteDriveItemInfo {
  readonly id: string;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly path: string | null;
  readonly parentId: string | null;
  readonly mimeType: string | null;
  readonly sizeBytes: number | null;
  readonly writeEtag: string | null;
  readonly contentSha256: string | null;
  readonly modifiedAt: string | null;
  readonly lastModifiedDeviceName: string | null;
  readonly lastModifiedSource: DriveLastModifiedSource | null;
}

const VALID_SOURCES = new Set<DriveLastModifiedSource>([
  'drive',
  'mobile',
  'desktop',
  'web',
  'mcp',
  'server',
  'external',
]);

function parseRemoteDriveItem(raw: unknown): RemoteDriveItemInfo | null {
  const rec = asRecord(raw);
  if (!rec) {
    return null;
  }
  const id = asTrimmedString(rec.id);
  const name = asTrimmedString(rec.name);
  if (!id || !name) {
    return null;
  }
  const rawSource = asTrimmedString(rec.last_modified_source)?.toLowerCase() as
    | DriveLastModifiedSource
    | undefined;
  const source = rawSource && VALID_SOURCES.has(rawSource) ? rawSource : null;
  const kind = rec.kind === 'folder' ? 'folder' : 'file';
  return {
    id,
    kind,
    name,
    path: asTrimmedString(rec.path),
    parentId: asTrimmedString(rec.parent_id),
    mimeType: asTrimmedString(rec.mime_type),
    sizeBytes:
      typeof rec.size_bytes === 'number' && Number.isFinite(rec.size_bytes) ? rec.size_bytes : null,
    writeEtag: asTrimmedString(rec.write_etag) ?? asTrimmedString(rec.etag),
    contentSha256: asTrimmedString(rec.content_sha256)?.toLowerCase() ?? null,
    modifiedAt: asTrimmedString(rec.modified_at),
    lastModifiedDeviceName: asTrimmedString(rec.last_modified_device_name),
    lastModifiedSource: source,
  };
}

function extractWriteEtagFromResponse(data: unknown, etagHeader: string | null): string | null {
  const rec = asRecord(data);
  const fromBody =
    asTrimmedString(rec?.write_etag) ??
    asTrimmedString(asRecord(rec?.item)?.write_etag) ??
    asTrimmedString(rec?.etag);
  if (isStrongETag(fromBody)) {
    return fromBody;
  }
  if (isStrongETag(etagHeader)) {
    return etagHeader.trim();
  }
  return null;
}

function extractContentSha256FromResponse(data: unknown): string | null {
  const rec = asRecord(data);
  const sha =
    asTrimmedString(rec?.content_sha256) ?? asTrimmedString(asRecord(rec?.item)?.content_sha256);
  return sha ? sha.toLowerCase() : null;
}

type RemoteLookupResult<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'unauthorized'; readonly statusCode: number; readonly message: string }
  | {
      readonly kind: 'terminal_revoked';
      readonly reason: 'auth_revoked';
      readonly message: string;
    }
  | {
      readonly kind: 'retryable';
      readonly statusCode?: number;
      readonly error?: unknown;
      readonly message: string;
    }
  | { readonly kind: 'unverifiable'; readonly statusCode?: number; readonly message: string };

function isRetryableLookupStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function lookupAbortOrAuthOutcome(
  lookup: RemoteLookupResult<unknown>,
  retryCode = 'drive_conflict_lookup_retry',
): PendingReplayOutcome | null {
  if (lookup.kind === 'retryable') {
    return {
      kind: 'retryable',
      ...(lookup.statusCode !== undefined ? { statusCode: lookup.statusCode } : {}),
      ...(lookup.error !== undefined ? { error: lookup.error } : {}),
      code: retryCode,
      message: lookup.message,
      retryAfterMs: 1_500,
      abortPass: true,
    };
  }
  if (lookup.kind === 'unauthorized') {
    return {
      kind: 'unauthorized',
      statusCode: lookup.statusCode,
      message: lookup.message,
    };
  }
  if (lookup.kind === 'terminal_revoked') {
    return {
      kind: 'terminal_revoked',
      reason: lookup.reason,
      message: lookup.message,
    };
  }
  return null;
}

async function classifyNonOkLookupResponse(
  res: Response,
  nowMs: number,
  label: string,
): Promise<Exclude<RemoteLookupResult<never>, { readonly kind: 'ok' }>> {
  if (NOT_FOUND_STATUSES.has(res.status)) {
    await res.body?.cancel().catch(() => undefined);
    return { kind: 'not_found' };
  }
  if (res.status === 401) {
    const classified = await classifyHttpReplayResponse(res, { nowMs });
    if (classified.kind === 'terminal_revoked' && classified.reason === 'auth_revoked') {
      return {
        kind: 'terminal_revoked',
        reason: 'auth_revoked',
        message: classified.message ?? 'Sign-in was revoked',
      };
    }
    return {
      kind: 'unauthorized',
      statusCode: 401,
      message:
        classified.kind === 'unauthorized' && classified.message
          ? classified.message
          : 'Access token expired',
    };
  }
  await res.body?.cancel().catch(() => undefined);
  if (isRetryableLookupStatus(res.status)) {
    return {
      kind: 'retryable',
      statusCode: res.status,
      message: `Temporary error ${label} (${res.status}).`,
    };
  }
  return {
    kind: 'unverifiable',
    statusCode: res.status,
    message: `Could not verify Drive item while ${label} (${res.status}).`,
  };
}

async function fetchRemoteDriveItem(
  ctx: PendingReplayContext<unknown>,
  itemId: string,
): Promise<RemoteLookupResult<RemoteDriveItemInfo>> {
  try {
    const res = await ctx.sendRequest(
      `/api/v1/drive/items/${encodeURIComponent(itemId)}?show_hidden=true`,
      {
        method: 'GET',
        includeIdempotencyKey: false,
        includeIfMatch: false,
      },
    );
    if (!res.ok) {
      return classifyNonOkLookupResponse(res, ctx.nowMs(), 'inspecting Drive item');
    }
    let body: unknown;
    try {
      body = (await res.json()) as unknown;
    } catch {
      return {
        kind: 'unverifiable',
        statusCode: res.status,
        message: 'Server returned unreadable JSON while inspecting Drive item.',
      };
    }
    const parsed = parseRemoteDriveItem(body);
    return parsed
      ? { kind: 'ok', value: parsed }
      : {
          kind: 'unverifiable',
          statusCode: res.status,
          message: 'Server returned an incomplete Drive item response.',
        };
  } catch (error) {
    return {
      kind: 'retryable',
      error,
      message: error instanceof Error ? error.message : 'Network error inspecting Drive item.',
    };
  }
}

async function findRemoteItemByNameInParent(
  ctx: PendingReplayContext<unknown>,
  parentId: string | null,
  name: string,
  existingNameHint?: string | null,
): Promise<RemoteLookupResult<RemoteDriveItemInfo>> {
  const exactTargets = new Set<string>();
  const foldedTargets = new Set<string>();
  for (const candidate of [existingNameHint, name]) {
    const trimmed = candidate?.trim();
    if (trimmed) {
      exactTargets.add(trimmed);
      foldedTargets.add(trimmed.toLowerCase());
    }
  }
  try {
    const params = new URLSearchParams({ show_hidden: 'true', limit: '200' });
    if (parentId) {
      params.set('parent_id', parentId);
    }
    let cursor: string | null = null;
    let foldedMatch: RemoteDriveItemInfo | null = null;
    for (let page = 0; page < 10; page += 1) {
      if (cursor) {
        params.set('cursor', cursor);
      }
      const res = await ctx.sendRequest(`/api/v1/drive/items?${params.toString()}`, {
        method: 'GET',
        includeIdempotencyKey: false,
        includeIfMatch: false,
      });
      if (!res.ok) {
        return classifyNonOkLookupResponse(res, ctx.nowMs(), 'listing Drive folder');
      }
      let rawBody: unknown;
      try {
        rawBody = (await res.json()) as unknown;
      } catch {
        return {
          kind: 'unverifiable',
          statusCode: res.status,
          message: 'Server returned unreadable JSON while listing Drive folder.',
        };
      }
      const body = asRecord(rawBody);
      if (!body || !Array.isArray(body.items)) {
        return {
          kind: 'unverifiable',
          statusCode: res.status,
          message: 'Server returned an invalid Drive folder listing.',
        };
      }
      for (const entry of body.items) {
        const parsed = parseRemoteDriveItem(entry);
        if (!parsed) {
          continue;
        }
        if (exactTargets.has(parsed.name)) {
          return { kind: 'ok', value: parsed };
        }
        if (!foldedMatch && foldedTargets.has(parsed.name.toLowerCase())) {
          foldedMatch = parsed;
        }
      }
      if (!body.has_more || typeof body.next_cursor !== 'string' || !body.next_cursor) {
        break;
      }
      cursor = body.next_cursor;
    }
    return foldedMatch ? { kind: 'ok', value: foldedMatch } : { kind: 'not_found' };
  } catch (error) {
    return {
      kind: 'retryable',
      error,
      message: error instanceof Error ? error.message : 'Network error listing Drive folder.',
    };
  }
}

async function downloadRemoteBytes(
  ctx: PendingReplayContext<unknown>,
  itemId: string,
): Promise<RemoteLookupResult<Uint8Array>> {
  try {
    const res = await ctx.sendRequest(
      `/api/v1/drive/items/${encodeURIComponent(itemId)}/download`,
      {
        method: 'GET',
        includeIdempotencyKey: false,
        includeIfMatch: false,
        headers: { Accept: '*/*' },
      },
    );
    if (!res.ok) {
      return classifyNonOkLookupResponse(res, ctx.nowMs(), 'downloading remote Drive bytes');
    }
    return { kind: 'ok', value: new Uint8Array(await res.arrayBuffer()) };
  } catch (error) {
    return {
      kind: 'retryable',
      error,
      message: error instanceof Error ? error.message : 'Network error downloading Drive bytes.',
    };
  }
}

function normalizeParentKey(parentId: string | null | undefined): string {
  return parentId?.trim() || '__root__';
}

function sameFoldedName(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = a?.trim().toLowerCase() ?? '';
  const right = b?.trim().toLowerCase() ?? '';
  return left.length > 0 && left === right;
}

export interface CausalDependencyCandidate {
  readonly action: DrivePendingAction;
  readonly entityId: string;
  readonly kind?: 'file' | 'folder';
  readonly parentId?: string | null;
  readonly destinationId?: string | null;
  readonly targetName?: string | null;
  /** Optional known ancestor folder IDs (ordered closest-to-root or any chain) for deep server folders. */
  readonly ancestorIds?: readonly string[];
}

interface DriveAncestryGraph {
  readonly parentsByItem: Map<string, Set<string>>;
  readonly aliasesByItem: Map<string, Set<string>>;
  readonly knownRoots: Set<string>;
  readonly linkParent: (
    childId: string | null | undefined,
    parentId: string | null | undefined,
  ) => void;
  readonly isSameOrDescendantOf: (
    nodeId: string | null | undefined,
    ancestorId: string | null | undefined,
  ) => boolean;
}

async function buildDriveAncestryGraph(
  driveRows: readonly PendingChangeRecord[],
  staging: DurableDriveStagingStore,
  driveStore?: DriveReadThroughStore,
  cacheStore?: CacheStore,
): Promise<DriveAncestryGraph> {
  const links = await staging.listLinks();
  const parentsByItem = new Map<string, Set<string>>();
  const aliasesByItem = new Map<string, Set<string>>();
  const knownRoots = new Set<string>();

  const addEdge = (map: Map<string, Set<string>>, from: string, to: string) => {
    let set = map.get(from);
    if (!set) {
      set = new Set<string>();
      map.set(from, set);
    }
    set.add(to);
  };

  const linkAlias = (a: string | null | undefined, b: string | null | undefined) => {
    const cleanA = a?.trim();
    const cleanB = b?.trim();
    if (!cleanA || !cleanB || cleanA === cleanB) {
      return;
    }
    addEdge(aliasesByItem, cleanA, cleanB);
    addEdge(aliasesByItem, cleanB, cleanA);
  };

  const linkParent = (childId: string | null | undefined, parentId: string | null | undefined) => {
    const child = childId?.trim();
    if (!child) {
      return;
    }
    const parent = parentId?.trim();
    if (!parent) {
      if (parentId === null) {
        knownRoots.add(child);
      }
      return;
    }
    if (child === parent) {
      return;
    }
    addEdge(parentsByItem, child, parent);
  };

  for (const link of links) {
    if (link.serverId) {
      linkAlias(link.localId, link.serverId);
    }
    linkParent(link.localId, link.parentId);
    if (link.serverId) {
      linkParent(link.serverId, link.parentId);
    }
  }

  if (driveStore || cacheStore) {
    try {
      const parentMap = driveStore
        ? await driveStore.readParentMap()
        : await readDriveParentMapFromStore({ cache: cacheStore! });
      for (const [itemId, parentId] of parentMap) {
        linkParent(itemId, parentId?.trim() || null);
      }
    } catch {
      // Cache is disposable/optional; fall back cleanly to durable links and queue rows.
    }
  }

  for (const row of driveRows) {
    const p = asRecord(row.payload);
    if (!p) {
      continue;
    }
    if (row.action === DRIVE_PENDING_ACTIONS.ITEM_MOVE) {
      if ('sourceParentId' in p) {
        linkParent(row.entityId, (p.sourceParentId as string | null | undefined) ?? undefined);
      }
      if ('destinationId' in p) {
        linkParent(row.entityId, (p.destinationId as string | null | undefined) ?? undefined);
      }
    } else if ('parentId' in p) {
      linkParent(row.entityId, (p.parentId as string | null | undefined) ?? undefined);
    }
  }

  const isSameOrDescendantOf = (
    nodeId: string | null | undefined,
    ancestorId: string | null | undefined,
  ): boolean => {
    const cleanAncestor = ancestorId?.trim();
    const start = nodeId?.trim();
    if (!cleanAncestor || !start) {
      return false;
    }
    // Expand the ancestor target with its aliases (local_drv_fld_X <-> server ID).
    const targetIds = new Set<string>([cleanAncestor]);
    const ancestorAliases = aliasesByItem.get(cleanAncestor);
    if (ancestorAliases) {
      for (const alias of ancestorAliases) {
        targetIds.add(alias);
      }
    }

    const queue: string[] = [start];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (targetIds.has(cur)) {
        return true;
      }
      if (visited.has(cur)) {
        continue;
      }
      visited.add(cur);
      const aliases = aliasesByItem.get(cur);
      if (aliases) {
        for (const alias of aliases) {
          if (!visited.has(alias)) {
            queue.push(alias);
          }
        }
      }
      const parents = parentsByItem.get(cur);
      if (parents) {
        for (const p of parents) {
          if (!visited.has(p)) {
            queue.push(p);
          }
        }
      }
    }
    return false;
  };

  return {
    parentsByItem,
    aliasesByItem,
    knownRoots,
    linkParent,
    isSameOrDescendantOf,
  };
}

/**
 * Computes cross-item causal `dependsOnIds` across active queued Drive operations so
 * dependent mutations replay in safe order while unrelated subtrees run in parallel:
 * - Child creates/edits/renames/moves wait on their local parent or destination folder
 *   create and on any earlier queued rename/move of an ancestor folder.
 * - Creating, renaming, or moving an item into `(parentId, name)` waits on any earlier
 *   queued rename/move/trash vacating that same `(parentId, name)` slot.
 * - Trashing a folder transitively waits on queued moves OUT of or mutations inside
 *   any descendant of that folder at any depth.
 */
export async function discoverCausalDriveDependencies(
  durableStore: DurableStore,
  candidate: CausalDependencyCandidate,
  driveStagingStore?: DurableDriveStagingStore,
  cacheStore?: CacheStore,
  driveStore?: DriveReadThroughStore,
): Promise<string[]> {
  const driveRows = await durableStore.listPendingChanges({ entityType: 'drive' });
  const staging = driveStagingStore ?? createDurableDriveStagingStore({ durableStore });
  const graph = await buildDriveAncestryGraph(driveRows, staging, driveStore, cacheStore);

  graph.linkParent(candidate.entityId, candidate.parentId);
  graph.linkParent(candidate.entityId, candidate.destinationId);
  if (candidate.ancestorIds && candidate.ancestorIds.length > 0) {
    let prev = candidate.parentId?.trim() || candidate.entityId.trim();
    for (const anc of candidate.ancestorIds) {
      const cleanAnc = anc.trim();
      if (cleanAnc && cleanAnc !== prev) {
        graph.linkParent(prev, cleanAnc);
        prev = cleanAnc;
      }
    }
  }

  const { isSameOrDescendantOf } = graph;

  const deps: string[] = [];
  const seen = new Set<string>();
  const add = (id: string | null | undefined) => {
    const clean = id?.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      deps.push(clean);
    }
  };

  const targetParent =
    candidate.action === DRIVE_PENDING_ACTIONS.ITEM_MOVE
      ? (candidate.destinationId ?? null)
      : (candidate.parentId ?? null);
  const targetParentKey = normalizeParentKey(targetParent);

  for (const row of driveRows) {
    if (row.entityId === candidate.entityId) {
      continue;
    }

    // 1. Ancestor folder create/rename/move must finish before mutations inside that subtree.
    const rowPayload = asRecord(row.payload);
    const isAncestorFolderMutation =
      row.action === DRIVE_PENDING_ACTIONS.FOLDER_CREATE ||
      row.action === DRIVE_PENDING_ACTIONS.FILE_CREATE ||
      ((row.action === DRIVE_PENDING_ACTIONS.ITEM_RENAME ||
        row.action === DRIVE_PENDING_ACTIONS.ITEM_MOVE) &&
        rowPayload?.kind === 'folder');
    if (
      isAncestorFolderMutation &&
      (isSameOrDescendantOf(candidate.parentId, row.entityId) ||
        isSameOrDescendantOf(candidate.destinationId, row.entityId))
    ) {
      add(row.id);
    }

    // 2. Vacating a `(parentId, name)` slot before another item claims that name.
    if (
      candidate.targetName &&
      (candidate.action === DRIVE_PENDING_ACTIONS.FOLDER_CREATE ||
        candidate.action === DRIVE_PENDING_ACTIONS.FILE_CREATE ||
        candidate.action === DRIVE_PENDING_ACTIONS.ITEM_RENAME ||
        candidate.action === DRIVE_PENDING_ACTIONS.ITEM_MOVE)
    ) {
      if (row.action === DRIVE_PENDING_ACTIONS.ITEM_RENAME) {
        const p = row.payload as DriveItemRenamePayload | null;
        if (
          p &&
          normalizeParentKey(p.parentId) === targetParentKey &&
          sameFoldedName(p.previousName, candidate.targetName) &&
          !sameFoldedName(p.name, candidate.targetName)
        ) {
          add(row.id);
        }
      } else if (row.action === DRIVE_PENDING_ACTIONS.ITEM_MOVE) {
        const p = row.payload as DriveItemMovePayload | null;
        if (
          p &&
          normalizeParentKey(p.sourceParentId) === targetParentKey &&
          normalizeParentKey(p.destinationId) !== targetParentKey &&
          sameFoldedName(p.name, candidate.targetName)
        ) {
          add(row.id);
        }
      } else if (row.action === DRIVE_PENDING_ACTIONS.ITEM_TRASH) {
        const p = row.payload as DriveItemTrashPayload | null;
        if (
          p &&
          (p.parentId === undefined || normalizeParentKey(p.parentId) === targetParentKey) &&
          sameFoldedName(p.name, candidate.targetName)
        ) {
          add(row.id);
        }
      }
    }

    // 3. Trashing a folder must transitively wait for items moved OUT of it or mutated
    //    inside any nested descendant at any depth so descendant edits/moves are never lost.
    if (candidate.action === DRIVE_PENDING_ACTIONS.ITEM_TRASH && candidate.kind === 'folder') {
      const candidateFolderId = candidate.entityId;
      let isDescendantMutation = isSameOrDescendantOf(row.entityId, candidateFolderId);
      if (!isDescendantMutation && rowPayload) {
        if (row.action === DRIVE_PENDING_ACTIONS.ITEM_MOVE) {
          isDescendantMutation =
            isSameOrDescendantOf(asTrimmedString(rowPayload.sourceParentId), candidateFolderId) ||
            isSameOrDescendantOf(asTrimmedString(rowPayload.destinationId), candidateFolderId);
        } else {
          isDescendantMutation = isSameOrDescendantOf(
            asTrimmedString(rowPayload.parentId),
            candidateFolderId,
          );
        }
      }
      if (isDescendantMutation) {
        add(row.id);
      }
    }
  }

  return deps;
}

/**
 * Refreshes `drive_pending_links` when starting a brand-new offline session for a
 * server-origin item (i.e. no queued rows currently pending for `itemKey`) so a stale
 * ETag from an earlier synced session never overrides the freshly observed listing ETag.
 */
async function syncFreshOfflineItemLink(
  durableStore: DurableStore,
  staging: DurableDriveStagingStore,
  options: {
    readonly itemId: string;
    readonly kind: 'file' | 'folder';
    readonly parentId?: string | null;
    readonly name?: string | null;
    readonly writeEtag?: string | null;
    readonly contentSha256?: string | null;
  },
): Promise<void> {
  if (isLocalDriveId(options.itemId)) {
    return;
  }
  const existingPending = await durableStore.listPendingChangesForItem(
    driveItemQueueKey(options.itemId),
  );
  if (existingPending.length > 0) {
    return;
  }
  const cleanEtag = isStrongETag(options.writeEtag) ? options.writeEtag.trim() : null;
  const existingLink = await staging.getLink(options.itemId);
  if (cleanEtag) {
    await staging.upsertLink({
      localId: options.itemId,
      serverId: options.itemId,
      kind: options.kind,
      ...(options.parentId !== undefined ? { parentId: options.parentId } : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
      writeEtag: cleanEtag,
      ...(options.contentSha256 !== undefined ? { contentSha256: options.contentSha256 } : {}),
      etagTrusted: true,
    });
  } else if (existingLink) {
    await staging.upsertLink({
      localId: options.itemId,
      serverId: options.itemId,
      kind: options.kind,
      writeEtag: null,
      etagTrusted: false,
    });
  }
}

function mergeDependsOnIds(
  explicit: readonly string[] | undefined,
  discovered: readonly (string | null | undefined)[],
): readonly string[] | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of [...(explicit ?? []), ...discovered]) {
    const clean = id?.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out.length > 0 ? out : undefined;
}

// -----------------------------------------------------------------------------
// Enqueue helpers
// -----------------------------------------------------------------------------

export interface EnqueueDriveFolderCreateInput {
  readonly name: string;
  readonly parentId?: string | null;
  readonly localFolderId?: string;
  readonly localDeviceName?: string | null;
  readonly localModifiedAt?: string;
  readonly reuseExisting?: boolean;
  readonly dependsOnIds?: readonly string[];
  readonly driveStore?: DriveReadThroughStore;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => Promise<void> | void;
}

export interface EnqueueDriveFolderCreateResult {
  readonly localFolderId: string;
  readonly record: PendingChangeRecord;
}

export async function enqueueDriveFolderCreate(
  engine: PendingChangesEngine,
  durableStore: DurableStore,
  input: EnqueueDriveFolderCreateInput,
  driveStagingStore?: DurableDriveStagingStore,
  driveStore?: DriveReadThroughStore,
): Promise<EnqueueDriveFolderCreateResult> {
  const name = input.name.trim();
  if (!name) {
    throw new Error('enqueueDriveFolderCreate requires a non-empty folder name.');
  }
  const localFolderId = input.localFolderId?.trim() || newLocalDriveFolderId();
  const parentId = input.parentId?.trim() || null;
  const staging = driveStagingStore ?? createDurableDriveStagingStore({ durableStore });
  const causalDeps = await discoverCausalDriveDependencies(
    durableStore,
    {
      action: DRIVE_PENDING_ACTIONS.FOLDER_CREATE,
      entityId: localFolderId,
      kind: 'folder',
      parentId,
      targetName: name,
    },
    staging,
    undefined,
    driveStore ?? input.driveStore,
  );
  const idempotencyKey = newIdempotencyKey();
  const localModifiedAt = input.localModifiedAt ?? new Date().toISOString();

  await staging.upsertLink({
    localId: localFolderId,
    kind: 'folder',
    parentId,
    name,
    createDispatched: false,
    createIdempotencyKey: idempotencyKey,
  });

  const record = await engine.enqueue<DriveFolderCreatePayload>({
    itemKey: driveItemQueueKey(localFolderId),
    entityType: 'drive',
    entityId: localFolderId,
    action: DRIVE_PENDING_ACTIONS.FOLDER_CREATE,
    idempotencyKey,
    dependsOnIds: mergeDependsOnIds(input.dependsOnIds, causalDeps),
    payload: {
      localFolderId,
      name,
      parentId,
      localModifiedAt,
      ...(input.localDeviceName ? { localDeviceName: input.localDeviceName } : {}),
      ...(input.reuseExisting ? { reuseExisting: true } : {}),
    },
    displayLabel: `Create folder “${name}”`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });

  return { localFolderId, record };
}

export interface EnqueueDriveFileCreateInput {
  readonly name: string;
  readonly parentId?: string | null;
  readonly localItemId?: string;
  readonly mimeType?: string | null;
  /** Raw bytes (either `bytes`, `textContent`, or an already-staged `localRelPath` + `contentSha256` + `byteSize`). */
  readonly bytes?: Uint8Array;
  readonly textContent?: string;
  readonly localRelPath?: string | null;
  readonly byteSize?: number;
  readonly contentSha256?: string;
  readonly localDeviceName?: string | null;
  readonly localModifiedAt?: string;
  readonly collisionPolicy?: 'create_only' | 'replace' | 'keep_both';
  readonly conflictCopy?: DriveConflictCopyMetadata;
  readonly dependsOnIds?: readonly string[];
  readonly binaryFiles?: BinaryFileStore;
  readonly filesystem?: StorageFilesystem;
  readonly pendingUploadsDir?: string;
  readonly driveStore?: DriveReadThroughStore;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => Promise<void> | void;
}

export interface EnqueueDriveFileCreateResult {
  readonly localItemId: string;
  readonly contentSha256: string;
  readonly record: PendingChangeRecord;
}

export async function enqueueDriveFileCreate(
  engine: PendingChangesEngine,
  durableStore: DurableStore,
  input: EnqueueDriveFileCreateInput,
  driveStagingStore?: DurableDriveStagingStore,
  driveStore?: DriveReadThroughStore,
): Promise<EnqueueDriveFileCreateResult> {
  const name = input.name.trim();
  if (!name) {
    throw new Error('enqueueDriveFileCreate requires a non-empty file name.');
  }
  const localItemId = input.localItemId?.trim() || newLocalDriveFileId();
  const parentId = input.parentId?.trim() || null;
  const staging = driveStagingStore ?? createDurableDriveStagingStore({ durableStore });
  const causalDeps = await discoverCausalDriveDependencies(
    durableStore,
    {
      action: DRIVE_PENDING_ACTIONS.FILE_CREATE,
      entityId: localItemId,
      kind: 'file',
      parentId,
      targetName: name,
    },
    staging,
    undefined,
    driveStore ?? input.driveStore,
  );
  const idempotencyKey = newIdempotencyKey();
  const localModifiedAt = input.localModifiedAt ?? new Date().toISOString();

  let localRelPath = input.localRelPath?.trim() || null;
  let inlineTextContent: string | null = null;
  let byteSize = input.byteSize ?? 0;
  let contentSha256 = input.contentSha256?.trim().toLowerCase() ?? '';

  if (input.bytes) {
    byteSize = input.bytes.byteLength;
    contentSha256 = contentSha256 || sha256HexBytes(input.bytes);
    if (input.binaryFiles && input.pendingUploadsDir) {
      const rel = `drive-pending/${localItemId}/${sanitizeFileSegment(name)}`;
      const fullPath = joinStoragePath(input.pendingUploadsDir, rel);
      if (input.filesystem) {
        await input.filesystem.ensureDir(
          joinStoragePath(input.pendingUploadsDir, 'drive-pending', localItemId),
        );
      }
      await input.binaryFiles.writeBytes(fullPath, input.bytes);
      localRelPath = rel;
    }
    const textPreview = decodeUtf8IfPreviewable(input.bytes, input.mimeType, name);
    if (textPreview !== null && !localRelPath) {
      inlineTextContent = textPreview;
    }
  } else if (typeof input.textContent === 'string') {
    const encoded = new TextEncoder().encode(input.textContent);
    byteSize = encoded.byteLength;
    contentSha256 = contentSha256 || sha256Hex(input.textContent);
    inlineTextContent = input.textContent;
  }

  if (!contentSha256) {
    throw new Error('enqueueDriveFileCreate requires bytes, textContent, or contentSha256.');
  }

  await staging.upsertLink({
    localId: localItemId,
    kind: 'file',
    parentId,
    name,
    contentSha256,
    createDispatched: false,
    createIdempotencyKey: idempotencyKey,
  });

  const record = await engine.enqueue<DriveFileCreatePayload>({
    itemKey: driveItemQueueKey(localItemId),
    entityType: 'drive',
    entityId: localItemId,
    action: DRIVE_PENDING_ACTIONS.FILE_CREATE,
    idempotencyKey,
    dependsOnIds: mergeDependsOnIds(input.dependsOnIds, causalDeps),
    payload: {
      localItemId,
      name,
      parentId,
      ...(input.mimeType ? { mimeType: input.mimeType } : {}),
      byteSize,
      contentSha256,
      ...(localRelPath ? { localRelPath } : {}),
      ...(inlineTextContent !== null ? { inlineTextContent } : {}),
      localModifiedAt,
      ...(input.localDeviceName ? { localDeviceName: input.localDeviceName } : {}),
      collisionPolicy: input.collisionPolicy ?? 'create_only',
      ...(input.conflictCopy ? { conflictCopy: input.conflictCopy } : {}),
    },
    displayLabel: `Upload “${name}”`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });

  return { localItemId, contentSha256, record };
}

export interface EnqueueDriveFileEditInput {
  readonly itemId: string;
  readonly name: string;
  readonly parentId?: string | null;
  readonly mimeType?: string | null;
  readonly bytes?: Uint8Array;
  readonly textContent?: string;
  readonly localRelPath?: string | null;
  readonly byteSize?: number;
  readonly contentSha256?: string;
  readonly baseWriteEtag?: string | null;
  readonly baseContentSha256?: string | null;
  readonly localDeviceName?: string | null;
  readonly localModifiedAt?: string;
  readonly dependsOnIds?: readonly string[];
  readonly binaryFiles?: BinaryFileStore;
  readonly filesystem?: StorageFilesystem;
  readonly pendingUploadsDir?: string;
  readonly driveStore?: DriveReadThroughStore;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => Promise<void> | void;
}

export async function enqueueDriveFileEdit(
  engine: PendingChangesEngine,
  durableStore: DurableStore,
  input: EnqueueDriveFileEditInput,
  driveStagingStore?: DurableDriveStagingStore,
  driveStore?: DriveReadThroughStore,
): Promise<PendingChangeRecord> {
  const itemId = input.itemId.trim();
  if (!itemId) {
    throw new Error('enqueueDriveFileEdit requires a non-empty itemId.');
  }
  const name = input.name.trim() || 'File';
  const parentId = input.parentId?.trim() || null;
  const staging = driveStagingStore ?? createDurableDriveStagingStore({ durableStore });
  const causalDeps = await discoverCausalDriveDependencies(
    durableStore,
    {
      action: DRIVE_PENDING_ACTIONS.FILE_EDIT,
      entityId: itemId,
      kind: 'file',
      parentId,
    },
    staging,
    undefined,
    driveStore ?? input.driveStore,
  );
  const localModifiedAt = input.localModifiedAt ?? new Date().toISOString();
  const editKey = newIdempotencyKey();

  let localRelPath = input.localRelPath?.trim() || null;
  let inlineTextContent: string | null = null;
  let byteSize = input.byteSize ?? 0;
  let contentSha256 = input.contentSha256?.trim().toLowerCase() ?? '';

  if (input.bytes) {
    byteSize = input.bytes.byteLength;
    contentSha256 = contentSha256 || sha256HexBytes(input.bytes);
    if (input.binaryFiles && input.pendingUploadsDir) {
      const rel = `drive-pending/${itemId}/${editKey}-${sanitizeFileSegment(name)}`;
      const fullPath = joinStoragePath(input.pendingUploadsDir, rel);
      if (input.filesystem) {
        await input.filesystem.ensureDir(
          joinStoragePath(input.pendingUploadsDir, 'drive-pending', itemId),
        );
      }
      await input.binaryFiles.writeBytes(fullPath, input.bytes);
      localRelPath = rel;
    }
    const textPreview = decodeUtf8IfPreviewable(input.bytes, input.mimeType, name);
    if (textPreview !== null && !localRelPath) {
      inlineTextContent = textPreview;
    }
  } else if (typeof input.textContent === 'string') {
    const encoded = new TextEncoder().encode(input.textContent);
    byteSize = encoded.byteLength;
    contentSha256 = contentSha256 || sha256Hex(input.textContent);
    inlineTextContent = input.textContent;
  }

  if (!contentSha256) {
    throw new Error('enqueueDriveFileEdit requires bytes, textContent, or contentSha256.');
  }

  const baseWriteEtag = isStrongETag(input.baseWriteEtag) ? input.baseWriteEtag.trim() : null;
  const baseContentSha256 = input.baseContentSha256?.trim().toLowerCase() || null;
  await syncFreshOfflineItemLink(durableStore, staging, {
    itemId,
    kind: 'file',
    parentId,
    name,
    writeEtag: baseWriteEtag,
    ...(baseContentSha256 ? { contentSha256: baseContentSha256 } : {}),
  });

  return engine.enqueue<DriveFileEditPayload>({
    itemKey: driveItemQueueKey(itemId),
    entityType: 'drive',
    entityId: itemId,
    action: DRIVE_PENDING_ACTIONS.FILE_EDIT,
    idempotencyKey: editKey,
    ifMatch: baseWriteEtag,
    dependsOnIds: mergeDependsOnIds(input.dependsOnIds, causalDeps),
    payload: {
      itemId,
      name,
      parentId,
      ...(input.mimeType ? { mimeType: input.mimeType } : {}),
      byteSize,
      contentSha256,
      ...(localRelPath ? { localRelPath } : {}),
      ...(inlineTextContent !== null ? { inlineTextContent } : {}),
      ...(baseWriteEtag ? { baseWriteEtag } : {}),
      ...(baseContentSha256 ? { baseContentSha256 } : {}),
      localModifiedAt,
      ...(input.localDeviceName ? { localDeviceName: input.localDeviceName } : {}),
    },
    displayLabel: `Save “${name}”`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueDriveItemRenameInput {
  readonly itemId: string;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly previousName: string;
  readonly parentId?: string | null;
  readonly expectedWriteEtag?: string | null;
  readonly baseContentSha256?: string | null;
  readonly localDeviceName?: string | null;
  readonly localModifiedAt?: string;
  readonly capabilities?: CapabilitySource;
  readonly dependsOnIds?: readonly string[];
  readonly driveStore?: DriveReadThroughStore;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => Promise<void> | void;
}

export async function enqueueDriveItemRename(
  engine: PendingChangesEngine,
  input: EnqueueDriveItemRenameInput,
  durableStore?: DurableStore,
  driveStagingStore?: DurableDriveStagingStore,
  driveStore?: DriveReadThroughStore,
): Promise<PendingChangeRecord> {
  const itemId = input.itemId.trim();
  const name = input.name.trim();
  if (!itemId || !name) {
    throw new Error('enqueueDriveItemRename requires non-empty itemId and name.');
  }
  if (
    input.capabilities !== undefined &&
    !canQueueOfflineDriveStructuralMutation(input.capabilities)
  ) {
    throw new DriveCapabilityRequiredError(MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS);
  }
  const expectedWriteEtag = isStrongETag(input.expectedWriteEtag)
    ? input.expectedWriteEtag.trim()
    : null;
  const baseContentSha256 = input.baseContentSha256?.trim().toLowerCase() || null;
  const staging = durableStore
    ? (driveStagingStore ?? createDurableDriveStagingStore({ durableStore }))
    : undefined;
  const causalDeps = durableStore
    ? await discoverCausalDriveDependencies(
        durableStore,
        {
          action: DRIVE_PENDING_ACTIONS.ITEM_RENAME,
          entityId: itemId,
          kind: input.kind,
          parentId: input.parentId ?? null,
          targetName: name,
        },
        staging,
        undefined,
        driveStore ?? input.driveStore,
      )
    : [];
  if (durableStore && staging) {
    await syncFreshOfflineItemLink(durableStore, staging, {
      itemId,
      kind: input.kind,
      parentId: input.parentId ?? null,
      name: input.previousName.trim() || name,
      writeEtag: expectedWriteEtag,
      ...(baseContentSha256 ? { contentSha256: baseContentSha256 } : {}),
    });
  }

  return engine.enqueue<DriveItemRenamePayload>({
    itemKey: driveItemQueueKey(itemId),
    entityType: 'drive',
    entityId: itemId,
    action: DRIVE_PENDING_ACTIONS.ITEM_RENAME,
    ifMatch: expectedWriteEtag,
    dependsOnIds: mergeDependsOnIds(input.dependsOnIds, causalDeps),
    payload: {
      itemId,
      kind: input.kind,
      name,
      previousName: input.previousName.trim() || name,
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      ...(expectedWriteEtag ? { expectedWriteEtag } : {}),
      ...(baseContentSha256 ? { baseContentSha256 } : {}),
      localModifiedAt: input.localModifiedAt ?? new Date().toISOString(),
      ...(input.localDeviceName ? { localDeviceName: input.localDeviceName } : {}),
    },
    displayLabel: `Rename “${input.previousName.trim() || name}” to “${name}”`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueDriveItemMoveInput {
  readonly itemId: string;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly sourceParentId?: string | null;
  readonly destinationId: string | null;
  readonly expectedWriteEtag?: string | null;
  readonly baseContentSha256?: string | null;
  readonly localDeviceName?: string | null;
  readonly localModifiedAt?: string;
  readonly capabilities?: CapabilitySource;
  readonly dependsOnIds?: readonly string[];
  readonly driveStore?: DriveReadThroughStore;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => Promise<void> | void;
}

export async function enqueueDriveItemMove(
  engine: PendingChangesEngine,
  durableStore: DurableStore,
  input: EnqueueDriveItemMoveInput,
  driveStagingStore?: DurableDriveStagingStore,
  driveStore?: DriveReadThroughStore,
): Promise<PendingChangeRecord> {
  const itemId = input.itemId.trim();
  if (!itemId) {
    throw new Error('enqueueDriveItemMove requires a non-empty itemId.');
  }
  if (
    input.capabilities !== undefined &&
    !canQueueOfflineDriveStructuralMutation(input.capabilities)
  ) {
    throw new DriveCapabilityRequiredError(MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS);
  }
  const destinationId = input.destinationId?.trim() || null;
  const name = input.name.trim() || (input.kind === 'folder' ? 'Folder' : 'File');
  const staging = driveStagingStore ?? createDurableDriveStagingStore({ durableStore });
  const causalDeps = await discoverCausalDriveDependencies(
    durableStore,
    {
      action: DRIVE_PENDING_ACTIONS.ITEM_MOVE,
      entityId: itemId,
      kind: input.kind,
      parentId: input.sourceParentId ?? null,
      destinationId,
      targetName: name,
    },
    staging,
    undefined,
    driveStore ?? input.driveStore,
  );
  const expectedWriteEtag = isStrongETag(input.expectedWriteEtag)
    ? input.expectedWriteEtag.trim()
    : null;
  const baseContentSha256 = input.baseContentSha256?.trim().toLowerCase() || null;
  await syncFreshOfflineItemLink(durableStore, staging, {
    itemId,
    kind: input.kind,
    parentId: input.sourceParentId ?? null,
    name,
    writeEtag: expectedWriteEtag,
    ...(baseContentSha256 ? { contentSha256: baseContentSha256 } : {}),
  });

  return engine.enqueue<DriveItemMovePayload>({
    itemKey: driveItemQueueKey(itemId),
    entityType: 'drive',
    entityId: itemId,
    action: DRIVE_PENDING_ACTIONS.ITEM_MOVE,
    ifMatch: expectedWriteEtag,
    dependsOnIds: mergeDependsOnIds(input.dependsOnIds, causalDeps),
    payload: {
      itemId,
      kind: input.kind,
      name,
      ...(input.sourceParentId !== undefined ? { sourceParentId: input.sourceParentId } : {}),
      destinationId,
      ...(expectedWriteEtag ? { expectedWriteEtag } : {}),
      ...(baseContentSha256 ? { baseContentSha256 } : {}),
      localModifiedAt: input.localModifiedAt ?? new Date().toISOString(),
      ...(input.localDeviceName ? { localDeviceName: input.localDeviceName } : {}),
    },
    displayLabel: `Move “${name}”`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueDriveItemTrashInput {
  readonly itemId: string;
  readonly name: string;
  readonly kind: 'file' | 'folder';
  readonly parentId?: string | null;
  readonly knownActiveShareCount?: number;
  readonly confirmRevokeShares?: boolean;
  readonly expectedWriteEtag?: string | null;
  readonly baseContentSha256?: string | null;
  readonly localDeviceName?: string | null;
  readonly localModifiedAt?: string;
  readonly capabilities?: CapabilitySource;
  readonly dependsOnIds?: readonly string[];
  readonly durableStore?: DurableStore;
  readonly cacheStore?: CacheStore;
  readonly driveStore?: DriveReadThroughStore;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => Promise<void> | void;
}

export async function enqueueDriveItemTrash(
  engine: PendingChangesEngine,
  input: EnqueueDriveItemTrashInput,
  durableStore?: DurableStore,
  driveStagingStore?: DurableDriveStagingStore,
  driveStore?: DriveReadThroughStore,
): Promise<PendingChangeRecord> {
  const effectiveDurableStore = durableStore ?? input.durableStore;
  const itemId = input.itemId.trim();
  if (!itemId) {
    throw new Error('enqueueDriveItemTrash requires a non-empty itemId.');
  }
  if (
    input.capabilities !== undefined &&
    !canQueueOfflineDriveStructuralMutation(input.capabilities)
  ) {
    throw new DriveCapabilityRequiredError(MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS);
  }
  const known = Math.max(0, Math.floor(input.knownActiveShareCount ?? 0));
  if (driveTrashNeedsShareWarning(known) && input.confirmRevokeShares !== true) {
    throw new DriveTrashShareWarningRequiredError(known);
  }
  const name = input.name.trim() || (input.kind === 'folder' ? 'Folder' : 'File');
  const expectedWriteEtag = isStrongETag(input.expectedWriteEtag)
    ? input.expectedWriteEtag.trim()
    : null;
  const baseContentSha256 = input.baseContentSha256?.trim().toLowerCase() || null;
  const staging = effectiveDurableStore
    ? (driveStagingStore ?? createDurableDriveStagingStore({ durableStore: effectiveDurableStore }))
    : undefined;
  const causalDeps = effectiveDurableStore
    ? await discoverCausalDriveDependencies(
        effectiveDurableStore,
        {
          action: DRIVE_PENDING_ACTIONS.ITEM_TRASH,
          entityId: itemId,
          kind: input.kind,
          parentId: input.parentId ?? null,
        },
        staging,
        input.cacheStore,
        driveStore ?? input.driveStore,
      )
    : [];
  if (effectiveDurableStore && staging) {
    await syncFreshOfflineItemLink(effectiveDurableStore, staging, {
      itemId,
      kind: input.kind,
      parentId: input.parentId ?? null,
      name,
      writeEtag: expectedWriteEtag,
      ...(baseContentSha256 ? { contentSha256: baseContentSha256 } : {}),
    });
  }
  return engine.enqueue<DriveItemTrashPayload>({
    itemKey: driveItemQueueKey(itemId),
    entityType: 'drive',
    entityId: itemId,
    action: DRIVE_PENDING_ACTIONS.ITEM_TRASH,
    ifMatch: expectedWriteEtag,
    dependsOnIds: mergeDependsOnIds(input.dependsOnIds, causalDeps),
    payload: {
      itemId,
      name,
      kind: input.kind,
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      confirmedActiveShareCount: known,
      ...(expectedWriteEtag ? { expectedWriteEtag } : {}),
      ...(baseContentSha256 ? { baseContentSha256 } : {}),
      localModifiedAt: input.localModifiedAt ?? new Date().toISOString(),
      ...(input.localDeviceName ? { localDeviceName: input.localDeviceName } : {}),
    },
    displayLabel: `Move “${name}” to Trash`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

// -----------------------------------------------------------------------------
// Replay Rule Registration
// -----------------------------------------------------------------------------

export function registerDriveReplayRules(
  registry: PendingChangesRegistry,
  deps: DriveReplayRulesDeps,
): () => void {
  const { durableStore, cacheStore, driveStore, binaryFiles, filesystem, pendingUploadsDir } = deps;
  const staging = deps.driveStagingStore ?? createDurableDriveStagingStore({ durableStore });

  interface DriveReplayProjectionMeta {
    readonly fenceToken: FenceToken;
    readonly expectedGeneration: number;
  }

  function captureProjectionMeta(): DriveReplayProjectionMeta | null {
    if (!driveStore) {
      return null;
    }
    return {
      fenceToken: driveStore.captureFenceToken(),
      expectedGeneration: driveStore.captureGeneration(),
    };
  }

  function dedupeKnownParentIds(
    rawIds: readonly (string | null | undefined)[],
  ): (string | null)[] | undefined {
    const out: (string | null)[] = [];
    const seen = new Set<string>();
    for (const raw of rawIds) {
      if (raw === undefined) {
        continue;
      }
      const normalized = raw === null ? null : raw.trim() || null;
      const key = normalized === null ? '__root__' : normalized;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      out.push(normalized);
    }
    return out.length > 0 ? out : undefined;
  }

  async function resolveKnownParentIds(
    rawIds: readonly (string | null | undefined)[],
  ): Promise<(string | null)[] | undefined> {
    const resolvedList: (string | null)[] = [];
    for (const raw of rawIds) {
      if (raw === undefined) {
        continue;
      }
      if (raw === null) {
        resolvedList.push(null);
        continue;
      }
      const trimmed = raw.trim();
      if (!trimmed) {
        continue;
      }
      const resolved = await resolveParentServerId(trimmed);
      if (resolved.ok) {
        resolvedList.push(resolved.parentId);
      }
    }
    return dedupeKnownParentIds(resolvedList);
  }

  function makeItemOrRefetchDirective(
    rawPayload: unknown,
    serverId: string,
    meta: DriveReplayProjectionMeta | null,
    options?: {
      readonly isFolder?: boolean;
      readonly affectedParentIds?: readonly (string | null)[];
    },
  ): DriveReplayCacheProjectionDirective | undefined {
    if (!meta) {
      return undefined;
    }
    const affectedParentIds = options?.affectedParentIds
      ? dedupeKnownParentIds(options.affectedParentIds)
      : undefined;
    if (isCompleteDriveItem(rawPayload) && rawPayload.id.trim() === serverId) {
      return {
        kind: 'item',
        item: rawPayload,
        fenceToken: meta.fenceToken,
        expectedGeneration: meta.expectedGeneration,
        ...(affectedParentIds ? { affectedParentIds } : {}),
      };
    }
    return {
      kind: 'refetch',
      serverId,
      ...(options?.isFolder ? { isFolder: true } : {}),
      fenceToken: meta.fenceToken,
      expectedGeneration: meta.expectedGeneration,
      ...(affectedParentIds ? { affectedParentIds } : {}),
    };
  }

  function makeRefetchDirective(
    serverId: string,
    meta: DriveReplayProjectionMeta | null,
    options?: {
      readonly isFolder?: boolean;
      readonly affectedParentIds?: readonly (string | null)[];
    },
  ): DriveReplayCacheProjectionDirective | undefined {
    if (!meta) {
      return undefined;
    }
    const affectedParentIds = options?.affectedParentIds
      ? dedupeKnownParentIds(options.affectedParentIds)
      : undefined;
    return {
      kind: 'refetch',
      serverId,
      ...(options?.isFolder ? { isFolder: true } : {}),
      fenceToken: meta.fenceToken,
      expectedGeneration: meta.expectedGeneration,
      ...(affectedParentIds ? { affectedParentIds } : {}),
    };
  }

  function makeEvictedDirective(
    ids: readonly (string | null | undefined)[],
    meta: DriveReplayProjectionMeta | null,
    options?: {
      readonly affectedParentIds?: readonly (string | null)[];
    },
  ): DriveReplayCacheProjectionDirective | undefined {
    if (!meta) {
      return undefined;
    }
    const affectedParentIds = options?.affectedParentIds
      ? dedupeKnownParentIds(options.affectedParentIds)
      : undefined;
    return {
      kind: 'evicted',
      ids: dedupeDriveReplayIds(ids),
      fenceToken: meta.fenceToken,
      expectedGeneration: meta.expectedGeneration,
      ...(affectedParentIds ? { affectedParentIds } : {}),
    };
  }

  async function collectTrashEvictionIds(
    itemId: string,
    entityId: string | null | undefined,
    serverId: string | null,
  ): Promise<string[]> {
    const ids: (string | null | undefined)[] = [itemId, entityId, serverId];
    const localLink = await staging.getLink(itemId);
    if (localLink?.serverId) {
      ids.push(localLink.serverId);
    }
    const resolvedServer = serverId ?? localLink?.serverId ?? null;
    if (resolvedServer) {
      const siblingLinks = await staging.listLinksByServerId(resolvedServer);
      for (const link of siblingLinks) {
        ids.push(link.localId);
        if (link.serverId) {
          ids.push(link.serverId);
        }
      }
    }
    return dedupeDriveReplayIds(ids);
  }

  async function applyDriveReplaySuccessCache(
    _cache: CacheStore,
    record: PendingChangeRecord,
    data: unknown,
  ): Promise<void> {
    if (!driveStore) {
      return;
    }
    if (!isDriveReplayCacheProjectionDirective(data)) {
      await driveStore.markTreeIncomplete().catch(() => undefined);
      return;
    }

    switch (data.kind) {
      case 'item': {
        if (!isCompleteDriveItem(data.item)) {
          const invalidClearIds = dedupeKnownParentIds([...(data.affectedParentIds ?? [])]);
          await driveStore
            .markTreeIncomplete({
              expectedGeneration: data.expectedGeneration,
              ...(invalidClearIds ? { clearFolderListedIds: invalidClearIds } : {}),
            })
            .catch(() => undefined);
          return;
        }
        const itemParentId = data.item.parent_id?.trim() || null;
        const clearFolderListedIds = dedupeKnownParentIds([
          ...(data.affectedParentIds ?? []),
          itemParentId,
          ...(data.item.kind === 'folder' ? [data.item.id] : []),
        ]);
        try {
          const res = await driveStore.projectReplayedItem(data.item, {
            fenceToken: data.fenceToken,
            expectedGeneration: data.expectedGeneration,
          });
          if (
            !res.ok &&
            res.stoppedReason !== 'stale_generation' &&
            res.stoppedReason !== 'teardown'
          ) {
            await driveStore
              .markTreeIncomplete({
                expectedGeneration: data.expectedGeneration,
                ...(clearFolderListedIds ? { clearFolderListedIds } : {}),
              })
              .catch(() => undefined);
          }
        } catch {
          await driveStore
            .markTreeIncomplete({
              expectedGeneration: data.expectedGeneration,
              ...(clearFolderListedIds ? { clearFolderListedIds } : {}),
            })
            .catch(() => undefined);
        }
        return;
      }

      case 'refetch': {
        const isFolderHint = data.isFolder === true;
        const isFolderMoveOrRename =
          record.action === DRIVE_PENDING_ACTIONS.ITEM_RENAME ||
          record.action === DRIVE_PENDING_ACTIONS.ITEM_MOVE;
        const prevCached = isFolderHint
          ? await driveStore.readItem(data.serverId).catch(() => null)
          : null;
        const prevParentId = prevCached !== null ? prevCached.parent_id?.trim() || null : undefined;
        try {
          const fetched = await driveStore.fetchItem({
            id: data.serverId,
            showHidden: true,
            fenceToken: data.fenceToken,
            expectedGeneration: data.expectedGeneration,
          });
          const fetchedParentId = fetched.data.parent_id?.trim() || null;
          const fetchedIsFolder = isFolderHint || fetched.data.kind === 'folder';
          const clearFolderListedIds = dedupeKnownParentIds([
            ...(data.affectedParentIds ?? []),
            prevParentId,
            fetchedParentId,
            ...(fetchedIsFolder ? [data.serverId] : []),
          ]);
          if (!fetched.cacheWrite.committed) {
            if (
              fetched.cacheWrite.skipReason !== 'stale_generation' &&
              fetched.cacheWrite.skipReason !== 'teardown'
            ) {
              await driveStore
                .markTreeIncomplete({
                  expectedGeneration: data.expectedGeneration,
                  ...(clearFolderListedIds ? { clearFolderListedIds } : {}),
                })
                .catch(() => undefined);
            }
            return;
          }
          if (fetchedIsFolder && !fetched.cacheWrite.droppedByFence) {
            const pathChanged =
              prevCached !== null
                ? canonicalDrivePath(prevCached.path) !== canonicalDrivePath(fetched.data.path) ||
                  prevParentId !== fetchedParentId
                : isFolderMoveOrRename;
            // `fetchItem` never rewrites descendant paths: on any folder rename/move
            // refetch (including when a concurrent listing already updated the folder
            // row at `newPath` and caused `staleDroppedCount > 0`) or any folder path
            // change / stale-dropped folder refetch, clear `treeMeta.complete` and
            // affected folder-listed markers so stale descendant paths cannot survive.
            if (isFolderMoveOrRename || pathChanged || fetched.cacheWrite.staleDroppedCount > 0) {
              await driveStore
                .markTreeIncomplete({
                  expectedGeneration: data.expectedGeneration,
                  ...(clearFolderListedIds ? { clearFolderListedIds } : {}),
                })
                .catch(() => undefined);
            }
          }
        } catch {
          const catchClearIds = dedupeKnownParentIds([
            ...(data.affectedParentIds ?? []),
            prevParentId,
            ...(isFolderHint ? [data.serverId] : []),
          ]);
          await driveStore
            .markTreeIncomplete({
              expectedGeneration: data.expectedGeneration,
              ...(catchClearIds ? { clearFolderListedIds: catchClearIds } : {}),
            })
            .catch(() => undefined);
        }
        return;
      }

      case 'evicted': {
        if (data.ids.length === 0) {
          return;
        }
        const clearFolderListedIds = dedupeKnownParentIds([
          ...(data.affectedParentIds ?? []),
          ...data.ids,
        ]);
        const genOpt = {
          ...(data.expectedGeneration !== undefined
            ? { expectedGeneration: data.expectedGeneration }
            : {}),
          ...(clearFolderListedIds ? { clearFolderListedIds } : {}),
        };
        try {
          const res = await driveStore.evictSubtree(data.ids, {
            ...(data.expectedGeneration !== undefined
              ? { expectedGeneration: data.expectedGeneration }
              : {}),
          });
          if (
            !res.ok &&
            res.stoppedReason !== 'stale_generation' &&
            res.stoppedReason !== 'teardown'
          ) {
            await driveStore.markTreeIncomplete(genOpt).catch(() => undefined);
          }
        } catch {
          await driveStore.markTreeIncomplete(genOpt).catch(() => undefined);
        }
        return;
      }
    }
  }
  function resolveUploadLimits(): { readonly maxSimple: number; readonly chunkBytes: number } {
    const dynamic = deps.getUploadLimits?.();
    const maxSimple =
      dynamic?.maxSimpleUploadBytes && dynamic.maxSimpleUploadBytes > 0
        ? dynamic.maxSimpleUploadBytes
        : (deps.maxSimpleUploadBytes ?? DRIVE_DEFAULT_SIMPLE_UPLOAD_MAX_BYTES);
    let chunkBytes: number;
    if (dynamic?.tusChunkBytes && dynamic.tusChunkBytes > 0) {
      chunkBytes = Math.max(256 * 1024, Math.floor(dynamic.tusChunkBytes));
    } else if (
      typeof deps.tusChunkBytes === 'number' &&
      Number.isFinite(deps.tusChunkBytes) &&
      deps.tusChunkBytes > 0
    ) {
      chunkBytes = Math.max(1, Math.floor(deps.tusChunkBytes));
    } else {
      chunkBytes = DRIVE_DEFAULT_TUS_CHUNK_BYTES;
    }
    return {
      maxSimple,
      chunkBytes,
    };
  }

  function checkStructuralCapability(): PendingReplayOutcome | null {
    if (!deps.getCapabilities) {
      return null;
    }
    if (deps.isCapabilitiesLoaded && !deps.isCapabilitiesLoaded()) {
      return {
        kind: 'retryable',
        code: 'capabilities_loading',
        message: 'Waiting for server capabilities to finish loading.',
        retryAfterMs: 3_000,
        affectsReachability: false,
      };
    }
    const capabilities = deps.getCapabilities();
    if (capabilities !== undefined && !canQueueOfflineDriveStructuralMutation(capabilities)) {
      return {
        kind: 'waiting_user',
        code: DRIVE_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_MUTATION_PRECONDITIONS,
        message: getDriveMutationPreconditionsNotice(),
      };
    }
    return null;
  }

  async function resolveParentServerId(
    rawParentId: string | null | undefined,
  ): Promise<{ readonly ok: true; readonly parentId: string | null } | { readonly ok: false }> {
    const clean = rawParentId?.trim() || null;
    if (!clean) {
      return { ok: true, parentId: null };
    }
    if (!isLocalDriveId(clean)) {
      const remapped = await staging.getLink(clean);
      return { ok: true, parentId: remapped?.serverId ?? clean };
    }
    const resolved = await staging.resolveServerId(clean);
    if (!resolved) {
      return { ok: false };
    }
    return { ok: true, parentId: resolved };
  }

  async function resolveItemServerId(
    rawItemId: string,
  ): Promise<{ readonly ok: true; readonly serverId: string } | { readonly ok: false }> {
    const clean = rawItemId.trim();
    if (!clean) {
      return { ok: false };
    }
    const link = await staging.getLink(clean);
    if (!isLocalDriveId(clean)) {
      return { ok: true, serverId: link?.serverId ?? clean };
    }
    if (!link?.serverId) {
      return { ok: false };
    }
    return { ok: true, serverId: link.serverId };
  }

  async function resolveChainedWriteEtag(
    itemId: string,
    serverId: string,
    fallbackEtag: string | null | undefined,
    forceOverwrite?: boolean,
  ): Promise<string | null> {
    if (forceOverwrite) {
      return isStrongETag(fallbackEtag) ? fallbackEtag.trim() : null;
    }
    const byLocal = await staging.getLink(itemId);
    if (byLocal?.etagTrusted && isStrongETag(byLocal.writeEtag)) {
      return byLocal.writeEtag.trim();
    }
    if (serverId !== itemId) {
      const byServer = await staging.getLinkByServerId(serverId);
      if (byServer?.etagTrusted && isStrongETag(byServer.writeEtag)) {
        return byServer.writeEtag.trim();
      }
    }
    return isStrongETag(fallbackEtag) ? fallbackEtag.trim() : null;
  }

  async function recordChainedItemState(options: {
    readonly localId: string;
    readonly serverId: string;
    readonly kind: 'file' | 'folder';
    readonly parentId?: string | null;
    readonly name?: string | null;
    readonly writeEtag?: string | null;
    readonly contentSha256?: string | null;
  }): Promise<void> {
    const cleanEtag = isStrongETag(options.writeEtag) ? options.writeEtag.trim() : null;
    const etagPatch =
      cleanEtag !== null
        ? { writeEtag: cleanEtag, etagTrusted: true }
        : { writeEtag: null, etagTrusted: false };
    await staging.upsertLink({
      localId: options.localId,
      serverId: options.serverId,
      kind: options.kind,
      ...(options.parentId !== undefined ? { parentId: options.parentId } : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...etagPatch,
      ...(options.contentSha256 !== undefined ? { contentSha256: options.contentSha256 } : {}),
    });
    // Propagate updated server state across any sibling links referencing the same serverId.
    const siblings = await staging.listLinksByServerId(options.serverId);
    for (const sibling of siblings) {
      if (sibling.localId === options.localId) {
        continue;
      }
      await staging.upsertLink({
        localId: sibling.localId,
        serverId: options.serverId,
        kind: options.kind,
        ...(options.parentId !== undefined ? { parentId: options.parentId } : {}),
        ...(options.name !== undefined ? { name: options.name } : {}),
        ...etagPatch,
        ...(options.contentSha256 !== undefined ? { contentSha256: options.contentSha256 } : {}),
      });
    }
  }

  async function cleanupUnreferencedStagedFile(
    localRelPath: string | null | undefined,
    excludePendingId: string,
  ): Promise<void> {
    const cleanRel = localRelPath?.trim();
    if (!cleanRel || !pendingUploadsDir) {
      return;
    }
    const allDrivePending = await durableStore.listPendingChanges({ entityType: 'drive' });
    for (const row of allDrivePending) {
      if (row.id === excludePendingId) {
        continue;
      }
      const p = asRecord(row.payload);
      if (asTrimmedString(p?.localRelPath) === cleanRel) {
        return;
      }
    }
    const allConflicts = await staging.listConflicts();
    for (const conflict of allConflicts) {
      if (conflict.pendingChangeId === excludePendingId) {
        continue;
      }
      if (conflict.localRelPath === cleanRel || conflict.serverRelPath === cleanRel) {
        return;
      }
    }
    const fullPath =
      cleanRel.startsWith('/') || cleanRel.startsWith('file://')
        ? cleanRel
        : joinStoragePath(pendingUploadsDir, cleanRel);
    if (filesystem) {
      await filesystem.remove(fullPath).catch(() => undefined);
    } else if (binaryFiles) {
      await binaryFiles.deleteFile(fullPath).catch(() => undefined);
    }
  }

  async function readStagedUploadBytes(payload: {
    readonly localRelPath?: string | null;
    readonly inlineTextContent?: string | null;
  }): Promise<Uint8Array | null> {
    if (payload.localRelPath && binaryFiles) {
      const fullPath =
        pendingUploadsDir &&
        !payload.localRelPath.startsWith('/') &&
        !payload.localRelPath.startsWith('file://')
          ? joinStoragePath(pendingUploadsDir, payload.localRelPath)
          : payload.localRelPath;
      const bytes = await binaryFiles.readBytes(fullPath);
      if (bytes) {
        return bytes;
      }
    }
    if (typeof payload.inlineTextContent === 'string') {
      return new TextEncoder().encode(payload.inlineTextContent);
    }
    return null;
  }

  async function saveReadOnlyServerCopy(
    conflictId: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<string | null> {
    if (!binaryFiles || !pendingUploadsDir) {
      return null;
    }
    const rel = `drive-conflicts/${conflictId}/server-${sanitizeFileSegment(fileName)}`;
    const dir = joinStoragePath(pendingUploadsDir, 'drive-conflicts', conflictId);
    const fullPath = joinStoragePath(pendingUploadsDir, rel);
    if (filesystem) {
      await filesystem.ensureDir(dir);
    }
    await binaryFiles.writeBytes(fullPath, bytes);
    return rel;
  }

  type DriveUploadResult =
    | (PendingReplayOutcome & {
        readonly existingName?: string | null;
        readonly viaTus?: boolean;
      })
    | PendingReplayOutcome;

  function resolveSameOriginTusUrl(instanceUrl: string, location: string): string | null {
    try {
      const base = new URL(instanceUrl);
      const resolved = new URL(location, base);
      if (resolved.origin !== base.origin) {
        return null;
      }
      return resolved.toString();
    } catch {
      return null;
    }
  }

  async function classifyUploadConflictOrOutcome(
    response: Response,
    nowMs: number,
  ): Promise<DriveUploadResult> {
    const headerEtag = asTrimmedString(response.headers.get('etag'));
    const outcome = await classifyHttpReplayResponse(response, { nowMs });
    if (outcome.kind === 'conflict') {
      const problemRec = asRecord(outcome.problem);
      const existingName = asTrimmedString(problemRec?.existing_name);
      const bodyEtag = asTrimmedString(problemRec?.etag);
      const currentEtag = outcome.currentEtag ?? bodyEtag ?? headerEtag;
      return {
        ...outcome,
        currentEtag,
        ...(existingName ? { existingName } : {}),
      };
    }
    return outcome;
  }

  async function uploadBytesToServer(
    ctx: PendingReplayContext<unknown>,
    options: {
      readonly fileName: string;
      readonly parentId: string | null;
      readonly bytes: Uint8Array;
      readonly collision: 'create_only' | 'replace' | 'keep_both';
      readonly ifMatch: string | null;
      readonly idempotencyKey?: string;
      readonly tusUploadUrl?: string | null;
      readonly onTusUploadUrl?: (
        url: string | null,
        rotateIdempotencyKey?: boolean,
      ) => Promise<void>;
    },
  ): Promise<DriveUploadResult> {
    const { maxSimple, chunkBytes } = resolveUploadLimits();
    const useTus = Boolean(options.tusUploadUrl) || options.bytes.byteLength > maxSimple;

    if (!useTus) {
      const params = new URLSearchParams({ name: options.fileName });
      if (options.parentId) {
        params.set('parent_id', options.parentId);
      }
      if (options.collision === 'replace' || options.collision === 'keep_both') {
        params.set('collision', options.collision);
      }
      const headers: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
      };
      if (options.idempotencyKey) {
        headers['Idempotency-Key'] = options.idempotencyKey;
      }
      if (options.collision === 'replace' && isStrongETag(options.ifMatch)) {
        headers['If-Match'] = options.ifMatch.trim();
      }
      const response = await ctx.sendRequest(`/api/v1/drive/items/upload?${params.toString()}`, {
        method: 'POST',
        headers,
        body: options.bytes as unknown as BodyInit,
        includeIdempotencyKey: !options.idempotencyKey,
        includeIfMatch: false,
      });
      return classifyUploadConflictOrOutcome(response, ctx.nowMs());
    }

    // Resumable tus v1.0 upload path for files larger than simple upload cap.
    let uploadUrl = options.tusUploadUrl?.trim() || null;
    if (uploadUrl) {
      const validated = resolveSameOriginTusUrl(ctx.instanceUrl, uploadUrl);
      if (!validated) {
        await options.onTusUploadUrl?.(null, true);
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
          message: 'Resumable upload URL pointed to an unexpected origin.',
        };
      }
      uploadUrl = validated;
    }

    let offset = 0;

    if (!uploadUrl) {
      const metadata = buildTusUploadMetadata({
        filename: options.fileName,
        parent_id: options.parentId,
        collision: options.collision === 'create_only' ? null : options.collision,
      });
      const createHeaders: Record<string, string> = {
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(options.bytes.byteLength),
        'Upload-Metadata': metadata,
      };
      if (options.idempotencyKey) {
        createHeaders['Idempotency-Key'] = options.idempotencyKey;
      }
      if (options.collision === 'replace' && isStrongETag(options.ifMatch)) {
        createHeaders['If-Match'] = options.ifMatch.trim();
      }
      const createRes = await ctx.sendRequest('/api/v1/uploads', {
        method: 'POST',
        headers: createHeaders,
        includeIdempotencyKey: !options.idempotencyKey,
        includeIfMatch: false,
      });
      if (createRes.status !== 201 && createRes.status !== 200) {
        return classifyUploadConflictOrOutcome(createRes, ctx.nowMs());
      }
      const location = createRes.headers.get('location')?.trim() ?? '';
      await createRes.body?.cancel().catch(() => undefined);
      if (!location) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
          message: 'Resumable upload session returned no Location header.',
        };
      }
      const resolvedUrl = resolveSameOriginTusUrl(ctx.instanceUrl, location);
      if (!resolvedUrl) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
          message: 'Resumable upload Location header pointed to a different origin.',
        };
      }
      uploadUrl = resolvedUrl;
      await options.onTusUploadUrl?.(uploadUrl, false);
    } else {
      const headRes = await ctx.sendRequest(uploadUrl, {
        method: 'HEAD',
        headers: { 'Tus-Resumable': '1.0.0' },
        includeIdempotencyKey: false,
        includeIfMatch: false,
      });
      if (headRes.status === 404 || headRes.status === 410) {
        await headRes.body?.cancel().catch(() => undefined);
        await options.onTusUploadUrl?.(null, true);
        return {
          kind: 'retryable',
          code: 'tus_session_expired',
          message: 'Upload session expired; restarting upload.',
          retryAfterMs: 0,
          affectsReachability: false,
        };
      }
      if (!headRes.ok) {
        return classifyHttpReplayResponse(headRes, { nowMs: ctx.nowMs() });
      }
      const committedItemId = asTrimmedString(headRes.headers.get('x-outpost-item-id'));
      const headEtag = asTrimmedString(headRes.headers.get('etag'));
      const parsedOffset = Number(headRes.headers.get('upload-offset') ?? '0');
      offset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;
      await headRes.body?.cancel().catch(() => undefined);
      if (committedItemId) {
        return {
          kind: 'succeeded',
          statusCode: 200,
          data: {
            id: committedItemId,
            ...(headEtag ? { write_etag: headEtag } : {}),
          },
          etag: headEtag,
          viaTus: true,
        };
      }
    }

    let lastResponseBody: unknown;
    let lastEtag: string | null = null;
    let committedItemId: string | null = null;
    let offsetResyncs = 0;

    while (offset < options.bytes.byteLength || options.bytes.byteLength === 0) {
      const end = Math.min(options.bytes.byteLength, offset + chunkBytes);
      const chunk = options.bytes.subarray(offset, end);
      const patchRes = await ctx.sendRequest(uploadUrl, {
        method: 'PATCH',
        headers: {
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': String(offset),
          'Content-Type': 'application/offset+octet-stream',
        },
        body: chunk as unknown as BodyInit,
        includeIdempotencyKey: false,
        includeIfMatch: false,
      });
      if (patchRes.status === 404 || patchRes.status === 410) {
        await patchRes.body?.cancel().catch(() => undefined);
        await options.onTusUploadUrl?.(null, true);
        return {
          kind: 'retryable',
          code: 'tus_session_expired',
          message: 'Upload session expired during transfer; restarting upload.',
          retryAfterMs: 0,
          affectsReachability: false,
        };
      }
      if (patchRes.status === 409) {
        const conflictOutcome = await classifyUploadConflictOrOutcome(patchRes, ctx.nowMs());
        if (conflictOutcome.kind === 'retryable') {
          return conflictOutcome;
        }
        if (
          conflictOutcome.kind === 'conflict' &&
          conflictOutcome.code.trim().toLowerCase() === 'already_exists'
        ) {
          return conflictOutcome;
        }
        // Offset mismatch on tus PATCH: re-query HEAD to resync Upload-Offset and resume.
        if (offsetResyncs < 3) {
          offsetResyncs += 1;
          const resyncHead = await ctx.sendRequest(uploadUrl, {
            method: 'HEAD',
            headers: { 'Tus-Resumable': '1.0.0' },
            includeIdempotencyKey: false,
            includeIfMatch: false,
          });
          if (resyncHead.ok) {
            const headItemId = asTrimmedString(resyncHead.headers.get('x-outpost-item-id'));
            const headEtag = asTrimmedString(resyncHead.headers.get('etag'));
            const serverOffset = Number(resyncHead.headers.get('upload-offset') ?? '0');
            await resyncHead.body?.cancel().catch(() => undefined);
            if (headItemId) {
              return {
                kind: 'succeeded',
                statusCode: 200,
                data: {
                  id: headItemId,
                  ...(headEtag ? { write_etag: headEtag } : {}),
                },
                etag: headEtag,
                viaTus: true,
              };
            }
            if (Number.isFinite(serverOffset) && serverOffset >= 0) {
              offset = serverOffset;
              continue;
            }
          } else {
            await resyncHead.body?.cancel().catch(() => undefined);
          }
        }
        return {
          kind: 'retryable',
          code: 'tus_offset_mismatch',
          message: 'Upload offset mismatch; retrying from server offset.',
          retryAfterMs: 500,
          affectsReachability: false,
        };
      }
      if (!patchRes.ok) {
        return classifyHttpReplayResponse(patchRes, { nowMs: ctx.nowMs() });
      }
      const nextOffset = Number(patchRes.headers.get('upload-offset') ?? String(end));
      const headerItemId = asTrimmedString(patchRes.headers.get('x-outpost-item-id'));
      const headerEtag = asTrimmedString(patchRes.headers.get('etag'));
      if (headerItemId) {
        committedItemId = headerItemId;
      }
      if (headerEtag) {
        lastEtag = headerEtag;
      }
      const classified = await classifyHttpReplayResponse(patchRes, { nowMs: ctx.nowMs() });
      if (classified.kind !== 'succeeded') {
        return classified;
      }
      if (classified.data !== undefined) {
        lastResponseBody = classified.data;
      }
      if (classified.etag) {
        lastEtag = classified.etag;
      }
      offset = Number.isFinite(nextOffset) ? nextOffset : end;
      if (options.bytes.byteLength === 0) {
        break;
      }
    }

    const finalData = committedItemId
      ? {
          ...(asRecord(lastResponseBody) ?? {}),
          id: committedItemId,
          ...(lastEtag ? { write_etag: lastEtag } : {}),
        }
      : lastResponseBody;

    return {
      kind: 'succeeded',
      statusCode: 200,
      data: finalData,
      etag: lastEtag,
      viaTus: true,
    };
  }

  async function pollDriveS3Job(
    ctx: PendingReplayContext<unknown>,
    jobId: string,
    options: {
      readonly pendingCode: string;
      readonly pendingMessage: string;
      readonly failedFallbackMessage: string;
      readonly currentMissingRetries?: number;
      readonly onJobMissingRetry: (nextRetries: number) => Promise<void>;
      readonly onJobMissingReconcile: () => Promise<PendingReplayOutcome>;
      readonly onJobFailed: (lastError: string) => Promise<PendingReplayOutcome>;
      readonly onSucceeded?: () => Promise<void>;
      readonly resolveSucceededData?: () => unknown | Promise<unknown>;
    },
  ): Promise<PendingReplayOutcome> {
    const response = await ctx.sendRequest(`/api/v1/jobs/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      includeIdempotencyKey: false,
      includeIfMatch: false,
    });
    if (NOT_FOUND_STATUSES.has(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      const nextRetries = (options.currentMissingRetries ?? 0) + 1;
      if (nextRetries >= 3) {
        return options.onJobMissingReconcile();
      }
      await options.onJobMissingRetry(nextRetries);
      return {
        kind: 'retryable',
        code: options.pendingCode,
        message: options.pendingMessage,
        retryAfterMs: DRIVE_JOB_POLL_MS,
        affectsReachability: false,
      };
    }
    const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
    if (outcome.kind !== 'succeeded') {
      return outcome;
    }
    const job = asRecord(outcome.data) ?? {};
    const status = typeof job.status === 'string' ? job.status : '';
    if (status === 'succeeded') {
      if (options.onSucceeded) {
        await options.onSucceeded();
      }
      const data = options.resolveSucceededData ? await options.resolveSucceededData() : job;
      return { kind: 'succeeded', statusCode: 200, data };
    }
    if (status === 'failed' || status === 'cancelled') {
      const lastError =
        (typeof job.last_error === 'string' && job.last_error.trim()) ||
        options.failedFallbackMessage;
      return options.onJobFailed(lastError);
    }
    return {
      kind: 'retryable',
      code: options.pendingCode,
      message: options.pendingMessage,
      retryAfterMs: DRIVE_JOB_POLL_MS,
      affectsReachability: false,
    };
  }

  /**
   * Local Disk ETags incorporate the file path, so renaming or moving a parent folder
   * changes child ETags even when the file's bytes are unchanged. On a `412`, if we
   * captured `baseContentSha256` and the server's bytes still have that exact SHA-256,
   * adopt the server's refreshed `write_etag` and retry once cleanly.
   */
  async function tryRecoverPathEtagShift(
    ctx: PendingReplayContext<unknown>,
    options: {
      readonly localId: string;
      readonly serverId: string;
      readonly kind: 'file' | 'folder';
      readonly baseContentSha256?: string | null;
      readonly alreadyRecovered?: boolean;
      readonly remote: RemoteDriveItemInfo | null;
      readonly markRecovered: () => Promise<void>;
    },
  ): Promise<PendingReplayOutcome | null> {
    if (options.alreadyRecovered || options.kind !== 'file') {
      return null;
    }
    const baseSha = options.baseContentSha256?.trim().toLowerCase() ?? '';
    const remote = options.remote;
    if (!baseSha || !remote || remote.kind !== 'file' || !isStrongETag(remote.writeEtag)) {
      return null;
    }
    let remoteSha = remote.contentSha256;
    if (!remoteSha) {
      const downloaded = await downloadRemoteBytes(ctx, remote.id);
      const abortOutcome = lookupAbortOrAuthOutcome(downloaded);
      if (abortOutcome) {
        return abortOutcome;
      }
      if (downloaded.kind === 'ok') {
        remoteSha = sha256HexBytes(downloaded.value);
      }
    }
    if (!remoteSha || remoteSha !== baseSha) {
      return null;
    }
    await recordChainedItemState({
      localId: options.localId,
      serverId: options.serverId,
      kind: 'file',
      parentId: remote.parentId,
      name: remote.name,
      writeEtag: remote.writeEtag,
      contentSha256: remoteSha,
    });
    await options.markRecovered();
    return {
      kind: 'retryable',
      code: 'drive_path_etag_refreshed',
      message: 'Refreshed version tag after folder move or rename; retrying.',
      retryAfterMs: 0,
      affectsReachability: false,
    };
  }

  async function stageFileConflictOrSelfHeal(
    ctx: PendingReplayContext<unknown>,
    options: {
      readonly conflictKind: DriveConflictKind;
      readonly localId: string;
      readonly serverItem: RemoteDriveItemInfo | null;
      readonly itemName: string;
      readonly parentId: string | null;
      readonly mimeType?: string | null;
      readonly localBytes: Uint8Array | null;
      readonly localRelPath?: string | null;
      readonly localContentText?: string | null;
      readonly localContentSha256: string;
      readonly localByteSize: number;
      readonly localModifiedAt: string;
      readonly localDeviceName?: string | null;
      readonly statusCode: number;
      readonly conflictCode: string;
      readonly fallbackMessage: string;
      readonly fallbackServerWriteEtag?: string | null;
      readonly projectionMeta?: DriveReplayProjectionMeta | null;
    },
  ): Promise<PendingReplayOutcome> {
    const remote = options.serverItem;

    // 1. Self-heal identical edits using content_sha256 first, falling back to
    //    downloading remote bytes and hashing when content_sha256 is absent.
    let remoteBytes: Uint8Array | null = null;
    let remoteSha = remote?.contentSha256 ?? null;

    if (remote && remote.kind === 'file') {
      if (remoteSha && remoteSha === options.localContentSha256) {
        await recordChainedItemState({
          localId: options.localId,
          serverId: remote.id,
          kind: 'file',
          parentId: remote.parentId ?? options.parentId,
          name: remote.name,
          writeEtag: remote.writeEtag,
          contentSha256: remoteSha,
        });
        await cleanupUnreferencedStagedFile(options.localRelPath, ctx.record.id);
        return {
          kind: 'succeeded',
          statusCode: 200,
          data: makeRefetchDirective(remote.id, options.projectionMeta ?? null, {
            affectedParentIds: dedupeKnownParentIds([
              options.parentId,
              ...(remote.parentId !== null ? [remote.parentId] : []),
            ]),
          }),
          etag: remote.writeEtag,
        };
      }

      if (!remoteSha) {
        const downloaded = await downloadRemoteBytes(ctx, remote.id);
        const abortOutcome = lookupAbortOrAuthOutcome(downloaded);
        if (abortOutcome) {
          return abortOutcome;
        }
        if (downloaded.kind === 'ok') {
          remoteBytes = downloaded.value;
          remoteSha = sha256HexBytes(remoteBytes);
          if (remoteSha === options.localContentSha256) {
            await recordChainedItemState({
              localId: options.localId,
              serverId: remote.id,
              kind: 'file',
              parentId: remote.parentId ?? options.parentId,
              name: remote.name,
              writeEtag: remote.writeEtag,
              contentSha256: remoteSha,
            });
            await cleanupUnreferencedStagedFile(options.localRelPath, ctx.record.id);
            return {
              kind: 'succeeded',
              statusCode: 200,
              data: makeRefetchDirective(remote.id, options.projectionMeta ?? null, {
                affectedParentIds: dedupeKnownParentIds([
                  options.parentId,
                  ...(remote.parentId !== null ? [remote.parentId] : []),
                ]),
              }),
              etag: remote.writeEtag,
            };
          }
        }
      }
    }

    // 2. Genuine divergence: fetch remote bytes (if not already downloaded) so the
    //    User can compare both versions read-only in Sync Issues.
    if (remote && remote.kind === 'file' && !remoteBytes) {
      const downloaded = await downloadRemoteBytes(ctx, remote.id);
      const abortOutcome = lookupAbortOrAuthOutcome(downloaded);
      if (abortOutcome) {
        return abortOutcome;
      }
      if (downloaded.kind === 'ok') {
        remoteBytes = downloaded.value;
        if (!remoteSha) {
          remoteSha = sha256HexBytes(remoteBytes);
        }
      }
    }

    const conflictId = `cnf_${newIdempotencyKey()}`;
    let serverRelPath: string | null = null;
    let serverContentText: string | null = null;
    if (remote && remoteBytes) {
      serverContentText = decodeUtf8IfPreviewable(
        remoteBytes,
        remote.mimeType ?? options.mimeType,
        remote.name,
      );
      serverRelPath = await saveReadOnlyServerCopy(conflictId, remote.name, remoteBytes);
    }

    const localText =
      options.localContentText ??
      (options.localBytes
        ? decodeUtf8IfPreviewable(options.localBytes, options.mimeType, options.itemName)
        : null);

    // IMPORTANT: On an offline-create 409 name collision, NEVER link `local_drv_…` to
    // the unrelated server file! Linking would let queued follow-ups (edits, renames,
    // moves, Trash) act on someone else's server file if the user picks Keep both or
    // Keep the server's.
    const isLocalCreateCollision =
      options.conflictKind === 'name_collision' && isLocalDriveId(options.localId);
    if (!isLocalCreateCollision) {
      await staging.upsertLink({
        localId: options.localId,
        ...(remote && !isLocalDriveId(options.localId) ? { serverId: remote.id } : {}),
        kind: 'file',
        etagTrusted: false,
      });
    } else {
      await staging.upsertLink({
        localId: options.localId,
        kind: 'file',
        etagTrusted: false,
      });
    }

    await staging.saveConflict({
      pendingChangeId: ctx.record.id,
      conflictId,
      source: 'in_app',
      conflictKind: options.conflictKind,
      itemId: remote?.id ?? options.localId,
      itemKind: 'file',
      itemName: options.itemName,
      itemPath: remote?.path ?? null,
      parentId: remote ? remote.parentId : options.parentId,
      mimeType: remote?.mimeType ?? options.mimeType ?? null,
      localRelPath: options.localRelPath ?? null,
      localContentText: localText,
      localContentSha256: options.localContentSha256,
      localByteSize: options.localByteSize,
      localModifiedAt: options.localModifiedAt,
      localDeviceName: options.localDeviceName ?? deps.getLocalDeviceName?.() ?? null,
      serverRelPath,
      serverContentText,
      serverContentSha256: remoteSha,
      serverByteSize: remote?.sizeBytes ?? remoteBytes?.byteLength ?? null,
      serverWriteEtag: remote?.writeEtag ?? options.fallbackServerWriteEtag ?? null,
      serverModifiedAt: remote?.modifiedAt ?? null,
      serverModifiedDeviceName: remote?.lastModifiedDeviceName ?? null,
      serverModifiedSource: remote?.lastModifiedSource ?? null,
    });

    const attribution = remote
      ? formatDriveAttributionLabel(remote.lastModifiedDeviceName, remote.lastModifiedSource)
      : null;
    const message =
      options.conflictKind === 'edit_vs_remote_delete'
        ? `“${options.itemName}” was deleted on the server while you edited it offline.`
        : attribution
          ? `“${options.itemName}” was modified on ${attribution}.`
          : options.fallbackMessage;

    return {
      kind: 'conflict',
      statusCode: options.statusCode,
      code: options.conflictCode,
      message,
      currentEtag: remote?.writeEtag ?? options.fallbackServerWriteEtag ?? null,
    };
  }

  async function stageStructuralConflict(
    ctx: PendingReplayContext<unknown>,
    options: {
      readonly conflictKind: DriveConflictKind;
      readonly itemId: string;
      readonly preserveItemId?: boolean;
      readonly itemKind: 'file' | 'folder';
      readonly itemName: string;
      readonly parentId?: string | null;
      readonly localModifiedAt?: string | null;
      readonly localDeviceName?: string | null;
      readonly remote: RemoteDriveItemInfo | null;
      readonly fallbackServerWriteEtag?: string | null;
      readonly statusCode: number;
      readonly code: string;
      readonly message: string;
    },
  ): Promise<PendingReplayOutcome> {
    const conflictId = `cnf_${newIdempotencyKey()}`;
    const resolvedWriteEtag = options.remote?.writeEtag ?? options.fallbackServerWriteEtag ?? null;
    await staging.saveConflict({
      pendingChangeId: ctx.record.id,
      conflictId,
      source: 'in_app',
      conflictKind: options.conflictKind,
      itemId: options.preserveItemId ? options.itemId : (options.remote?.id ?? options.itemId),
      itemKind: options.itemKind,
      itemName: options.itemName,
      itemPath: options.remote?.path ?? null,
      parentId: options.remote?.parentId ?? options.parentId ?? null,
      mimeType: options.remote?.mimeType ?? null,
      localModifiedAt: options.localModifiedAt ?? null,
      localDeviceName: options.localDeviceName ?? deps.getLocalDeviceName?.() ?? null,
      serverWriteEtag: resolvedWriteEtag,
      serverContentSha256: options.remote?.contentSha256 ?? null,
      serverByteSize: options.remote?.sizeBytes ?? null,
      serverModifiedAt: options.remote?.modifiedAt ?? null,
      serverModifiedDeviceName: options.remote?.lastModifiedDeviceName ?? null,
      serverModifiedSource: options.remote?.lastModifiedSource ?? null,
    });
    return {
      kind: 'conflict',
      statusCode: options.statusCode,
      code: options.code,
      message: options.message,
      currentEtag: resolvedWriteEtag,
    };
  }

  async function resolveSurvivingParentFallback(
    ctx: PendingReplayContext<unknown>,
    missingParentId: string,
  ): Promise<
    | { readonly kind: 'outcome'; readonly outcome: PendingReplayOutcome }
    | { readonly kind: 'resolved'; readonly parentId: string | null }
  > {
    const visited = new Set<string>([missingParentId]);

    const lookupCachedParent = async (folderId: string): Promise<string | null> => {
      const link = (await staging.getLink(folderId)) ?? (await staging.getLinkByServerId(folderId));
      if (link?.parentId && !isLocalDriveId(link.parentId)) {
        return link.parentId;
      }
      if (driveStore || cacheStore) {
        try {
          const rawParentId = driveStore
            ? await driveStore.readParentId(folderId)
            : await readDriveParentIdFromStore({ cache: cacheStore! }, folderId);
          const parentId = rawParentId?.trim() || null;
          if (parentId && !isLocalDriveId(parentId)) {
            return parentId;
          }
        } catch {
          // Cache is optional/disposable; fall through to Drive root.
        }
      }
      return null;
    };

    let candidate = await lookupCachedParent(missingParentId);
    for (let hop = 0; hop < 32 && candidate; hop += 1) {
      if (visited.has(candidate)) {
        return { kind: 'resolved', parentId: null };
      }
      visited.add(candidate);
      const lookup = await fetchRemoteDriveItem(ctx, candidate);
      const abortOutcome = lookupAbortOrAuthOutcome(lookup, 'drive_parent_fallback_retry');
      if (abortOutcome) {
        return { kind: 'outcome', outcome: abortOutcome };
      }
      if (lookup.kind === 'ok' && lookup.value.kind === 'folder') {
        return { kind: 'resolved', parentId: lookup.value.id };
      }
      if (lookup.kind !== 'not_found') {
        return { kind: 'resolved', parentId: null };
      }
      candidate = await lookupCachedParent(candidate);
    }
    return { kind: 'resolved', parentId: null };
  }

  // 1. Folder Create ----------------------------------------------------------
  const folderCreateRule: PendingActionReplayRule<DriveFolderCreatePayload> = {
    action: DRIVE_PENDING_ACTIONS.FOLDER_CREATE,
    abortPassOnTransientOutage: true,
    description:
      'Creates a Drive folder via POST /api/v1/drive/items/folders with Idempotency-Key and maps local_drv_fld_ IDs to server IDs for dependent child operations.',
    lateReplayPolicy:
      'Resolves local parent folder IDs before creating. Retries adopt an existing folder if the previous attempt already created it; genuine collisions stage a conflict in Sync Issues.',
    conflictPolicy:
      '409 name collision stages a Sync Issue so the User can Keep mine (merge/reuse), Keep the server’s, or Keep both.',
    execute: async (ctx) => {
      const persisted = await durableStore.getPendingChangeById(ctx.record.id);
      let activePayload =
        (persisted?.payload as DriveFolderCreatePayload | null) ?? ctx.record.payload;
      let activeIdempotencyKey = persisted?.idempotencyKey ?? ctx.record.idempotencyKey;
      if (!activePayload?.localFolderId?.trim() || !activePayload.name?.trim()) {
        return {
          kind: 'permanent_failed',
          code: 'validation_failed',
          message: 'drive.folder.create requires localFolderId and name.',
        };
      }
      const parentResolved = await resolveParentServerId(activePayload.parentId);
      if (!parentResolved.ok) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.PARENT_NOT_CREATED,
          message: `Parent folder for “${activePayload.name}” was not created on the server.`,
        };
      }
      const existingLink = await staging.getLink(activePayload.localFolderId);
      if (existingLink?.serverId) {
        const meta = captureProjectionMeta();
        const affectedParentIds = await resolveKnownParentIds([
          parentResolved.parentId,
          existingLink.parentId,
        ]);
        return {
          kind: 'succeeded',
          statusCode: 200,
          data: makeRefetchDirective(existingLink.serverId, meta, {
            isFolder: true,
            affectedParentIds,
          }),
        };
      }

      let currentParentId = parentResolved.parentId;
      let wasDispatched = Boolean(existingLink?.createDispatched);
      for (;;) {
        const meta = captureProjectionMeta();
        let response: Response;
        try {
          response = await ctx.sendRequest('/api/v1/drive/items/folders', {
            method: 'POST',
            headers: { 'Idempotency-Key': activeIdempotencyKey },
            includeIdempotencyKey: false,
            includeIfMatch: false,
            jsonBody: {
              name: activePayload.name.trim(),
              ...(currentParentId ? { parent_id: currentParentId } : {}),
              ...(activePayload.reuseExisting ? { reuse_existing: true } : {}),
            },
          });
        } catch (error) {
          // Only mark createDispatched when the request was not aborted before reaching the
          // server, so an offline/local failure never causes a silent merge on retry.
          if (!ctx.signal.aborted) {
            await staging.upsertLink({
              localId: activePayload.localFolderId,
              kind: 'folder',
              parentId: currentParentId,
              name: activePayload.name,
              createDispatched: true,
              createIdempotencyKey: activeIdempotencyKey,
            });
          }
          throw error;
        }
        if (response.status >= 500 || response.status === 408) {
          await staging.upsertLink({
            localId: activePayload.localFolderId,
            kind: 'folder',
            parentId: currentParentId,
            name: activePayload.name,
            createDispatched: true,
            createIdempotencyKey: activeIdempotencyKey,
          });
        }
        const outcome = await classifyUploadConflictOrOutcome(response, ctx.nowMs());
        if (outcome.kind === 'succeeded') {
          const created = parseRemoteDriveItem(outcome.data);
          const serverId = created?.id ?? asTrimmedString(asRecord(outcome.data)?.id);
          if (!serverId) {
            return {
              kind: 'permanent_failed',
              code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
              message: 'Server created the folder but returned no folder ID.',
            };
          }
          await recordChainedItemState({
            localId: activePayload.localFolderId,
            serverId,
            kind: 'folder',
            parentId: currentParentId,
            name: created?.name ?? activePayload.name.trim(),
          });
          return {
            ...outcome,
            data: makeItemOrRefetchDirective(outcome.data, serverId, meta, {
              isFolder: true,
              affectedParentIds: dedupeKnownParentIds([
                currentParentId,
                extractExplicitParentId(outcome.data),
              ]),
            }),
          };
        }

        if (
          outcome.kind === 'permanent_failed' &&
          typeof outcome.statusCode === 'number' &&
          NOT_FOUND_STATUSES.has(outcome.statusCode) &&
          activePayload.conflictCopy &&
          currentParentId !== null
        ) {
          const parentCheck = await fetchRemoteDriveItem(ctx, currentParentId);
          const parentAbort = lookupAbortOrAuthOutcome(parentCheck, 'drive_parent_fallback_retry');
          if (parentAbort) {
            return parentAbort;
          }
          if (parentCheck.kind === 'not_found') {
            const fallback = await resolveSurvivingParentFallback(ctx, currentParentId);
            if (fallback.kind === 'outcome') {
              return fallback.outcome;
            }
            const nextKey = newIdempotencyKey();
            currentParentId = fallback.parentId;
            activePayload = {
              ...activePayload,
              parentId: currentParentId,
            };
            activeIdempotencyKey = nextKey;
            wasDispatched = false;
            await durableStore.updatePendingChange(ctx.record.id, {
              payload: activePayload,
              idempotencyKey: nextKey,
            });
            await staging.upsertLink({
              localId: activePayload.localFolderId,
              serverId: null,
              kind: 'folder',
              parentId: currentParentId,
              name: activePayload.name,
              createDispatched: false,
              createIdempotencyKey: nextKey,
            });
            continue;
          }
        }

        if (outcome.kind === 'conflict' && outcome.statusCode === 409) {
          if (
            activePayload.conflictCopy &&
            activePayload.conflictCopy.attempt + 1 < DRIVE_MAX_CONFLICT_COPY_ATTEMPTS
          ) {
            const nextAttempt = activePayload.conflictCopy.attempt + 1;
            const nextName = formatDriveConflictCopyName(
              activePayload.conflictCopy.baseName,
              activePayload.conflictCopy.deviceName,
              activePayload.conflictCopy.dateIso,
              nextAttempt,
            );
            const nextKey = newIdempotencyKey();
            activePayload = {
              ...activePayload,
              name: nextName,
              conflictCopy: {
                ...activePayload.conflictCopy,
                attempt: nextAttempt,
              },
            };
            activeIdempotencyKey = nextKey;
            wasDispatched = false;
            await durableStore.updatePendingChange(ctx.record.id, {
              payload: activePayload,
              idempotencyKey: nextKey,
            });
            await staging.upsertLink({
              localId: activePayload.localFolderId,
              serverId: null,
              kind: 'folder',
              parentId: currentParentId,
              name: nextName,
              createDispatched: false,
              createIdempotencyKey: nextKey,
            });
            continue;
          }

          const existingNameHint = 'existingName' in outcome ? outcome.existingName : null;
          const lookup = await findRemoteItemByNameInParent(
            ctx,
            currentParentId,
            activePayload.name.trim(),
            existingNameHint,
          );
          const abortOutcome = lookupAbortOrAuthOutcome(lookup);
          if (abortOutcome) {
            return abortOutcome;
          }
          const remote = lookup.kind === 'ok' ? lookup.value : null;
          if (
            remote &&
            remote.kind === 'folder' &&
            (wasDispatched || activePayload.reuseExisting)
          ) {
            await recordChainedItemState({
              localId: activePayload.localFolderId,
              serverId: remote.id,
              kind: 'folder',
              parentId: currentParentId,
              name: remote.name,
            });
            return {
              kind: 'succeeded',
              statusCode: 200,
              data: makeRefetchDirective(remote.id, meta, {
                isFolder: true,
                affectedParentIds: dedupeKnownParentIds([
                  currentParentId,
                  ...(remote.parentId !== null ? [remote.parentId] : []),
                ]),
              }),
            };
          }
          return stageStructuralConflict(ctx, {
            conflictKind: 'name_collision',
            itemId: activePayload.localFolderId,
            itemKind: remote?.kind ?? 'folder',
            itemName: activePayload.name.trim(),
            parentId: currentParentId,
            localModifiedAt: activePayload.localModifiedAt,
            localDeviceName: activePayload.localDeviceName,
            remote,
            fallbackServerWriteEtag: outcome.currentEtag,
            statusCode: 409,
            code: DRIVE_QUEUE_ERROR_CODES.NAME_COLLISION,
            message: `An item named “${activePayload.name.trim()}” already exists in this folder.`,
          });
        }
        return outcome;
      }
    },
    onSuccessCache: applyDriveReplaySuccessCache,
  };

  // 2. File Create ------------------------------------------------------------
  const fileCreateRule: PendingActionReplayRule<DriveFileCreatePayload> = {
    action: DRIVE_PENDING_ACTIONS.FILE_CREATE,
    abortPassOnTransientOutage: true,
    description:
      'Uploads an offline-created Drive file via POST /api/v1/drive/items/upload (or tus v1.0 for large files) after its parent folder exists, chaining server ID and write_etag.',
    lateReplayPolicy:
      'Resolves local parent folder IDs before uploading. On 409 reconnect name collision, compares content_sha256 (or remote bytes) to self-heal identical files.',
    conflictPolicy:
      'Genuine 409 name collision stages a Drive conflict with both versions’ timestamps, attribution, and Keep mine / Keep the server’s / Keep both.',
    execute: async (ctx) => {
      const persisted = await durableStore.getPendingChangeById(ctx.record.id);
      let activePayload =
        (persisted?.payload as DriveFileCreatePayload | null) ?? ctx.record.payload;
      let activeIdempotencyKey = persisted?.idempotencyKey ?? ctx.record.idempotencyKey;
      const activeIfMatch = persisted?.ifMatch ?? ctx.record.ifMatch;
      if (!activePayload?.localItemId?.trim() || !activePayload.name?.trim()) {
        return {
          kind: 'permanent_failed',
          code: 'validation_failed',
          message: 'drive.file.create requires localItemId and name.',
        };
      }
      const parentResolved = await resolveParentServerId(activePayload.parentId);
      if (!parentResolved.ok) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.PARENT_NOT_CREATED,
          message: `Parent folder for “${activePayload.name}” was not created on the server.`,
        };
      }
      const bytes = await readStagedUploadBytes(activePayload);
      if (!bytes) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.STAGED_FILE_MISSING,
          message: `The offline copy of “${activePayload.name}” is no longer available on this device.`,
        };
      }

      let currentParentId = parentResolved.parentId;
      for (;;) {
        const meta = captureProjectionMeta();
        const collision = activePayload.collisionPolicy ?? 'create_only';
        const outcome = await uploadBytesToServer(ctx, {
          fileName: activePayload.name.trim(),
          parentId: currentParentId,
          bytes,
          collision,
          ifMatch: collision === 'replace' ? activeIfMatch : null,
          idempotencyKey: activeIdempotencyKey,
          tusUploadUrl: activePayload.tusUploadUrl,
          onTusUploadUrl: async (url, rotateKey) => {
            const nextKey = rotateKey ? newIdempotencyKey() : activeIdempotencyKey;
            activePayload = { ...activePayload, tusUploadUrl: url };
            activeIdempotencyKey = nextKey;
            await durableStore.updatePendingChange(ctx.record.id, {
              payload: activePayload,
              ...(rotateKey ? { idempotencyKey: nextKey } : {}),
            });
          },
        });

        if (outcome.kind === 'succeeded') {
          const created = parseRemoteDriveItem(outcome.data);
          const serverId = created?.id ?? asTrimmedString(asRecord(outcome.data)?.id);
          if (!serverId) {
            return {
              kind: 'permanent_failed',
              code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
              message: 'Server uploaded the file but returned no item ID.',
            };
          }
          const writeEtag =
            created?.writeEtag ?? extractWriteEtagFromResponse(outcome.data, outcome.etag ?? null);
          const contentSha256 =
            created?.contentSha256 ??
            extractContentSha256FromResponse(outcome.data) ??
            activePayload.contentSha256;
          await recordChainedItemState({
            localId: activePayload.localItemId,
            serverId,
            kind: 'file',
            parentId: created?.parentId ?? currentParentId,
            name: created?.name ?? activePayload.name.trim(),
            writeEtag,
            contentSha256,
          });
          await cleanupUnreferencedStagedFile(activePayload.localRelPath, ctx.record.id);
          const viaTus = 'viaTus' in outcome && outcome.viaTus === true;
          const fileCreateParents = dedupeKnownParentIds([
            currentParentId,
            extractExplicitParentId(outcome.data),
          ]);
          return {
            kind: 'succeeded',
            statusCode: outcome.statusCode,
            etag: outcome.etag,
            data: viaTus
              ? makeRefetchDirective(serverId, meta, { affectedParentIds: fileCreateParents })
              : makeItemOrRefetchDirective(outcome.data, serverId, meta, {
                  affectedParentIds: fileCreateParents,
                }),
          };
        }

        if (
          outcome.kind === 'permanent_failed' &&
          typeof outcome.statusCode === 'number' &&
          NOT_FOUND_STATUSES.has(outcome.statusCode) &&
          activePayload.conflictCopy &&
          currentParentId !== null
        ) {
          const parentCheck = await fetchRemoteDriveItem(ctx, currentParentId);
          const parentAbort = lookupAbortOrAuthOutcome(parentCheck, 'drive_parent_fallback_retry');
          if (parentAbort) {
            return parentAbort;
          }
          if (parentCheck.kind === 'not_found') {
            const fallback = await resolveSurvivingParentFallback(ctx, currentParentId);
            if (fallback.kind === 'outcome') {
              return fallback.outcome;
            }
            const nextKey = newIdempotencyKey();
            currentParentId = fallback.parentId;
            activePayload = {
              ...activePayload,
              parentId: currentParentId,
              tusUploadUrl: null,
            };
            activeIdempotencyKey = nextKey;
            await durableStore.updatePendingChange(ctx.record.id, {
              payload: activePayload,
              idempotencyKey: nextKey,
            });
            await staging.upsertLink({
              localId: activePayload.localItemId,
              serverId: null,
              kind: 'file',
              parentId: currentParentId,
              name: activePayload.name,
              etagTrusted: false,
            });
            continue;
          }
        }

        if (
          outcome.kind === 'conflict' &&
          outcome.statusCode === 409 &&
          activePayload.conflictCopy &&
          activePayload.conflictCopy.attempt + 1 < DRIVE_MAX_CONFLICT_COPY_ATTEMPTS
        ) {
          const nextAttempt = activePayload.conflictCopy.attempt + 1;
          const nextName = formatDriveConflictCopyName(
            activePayload.conflictCopy.baseName,
            activePayload.conflictCopy.deviceName,
            activePayload.conflictCopy.dateIso,
            nextAttempt,
          );
          const nextKey = newIdempotencyKey();
          activePayload = {
            ...activePayload,
            name: nextName,
            tusUploadUrl: null,
            conflictCopy: {
              ...activePayload.conflictCopy,
              attempt: nextAttempt,
            },
          };
          activeIdempotencyKey = nextKey;
          await durableStore.updatePendingChange(ctx.record.id, {
            payload: activePayload,
            idempotencyKey: nextKey,
          });
          await staging.upsertLink({
            localId: activePayload.localItemId,
            serverId: null,
            kind: 'file',
            parentId: currentParentId,
            name: nextName,
            etagTrusted: false,
          });
          continue;
        }

        if (
          outcome.kind === 'conflict' &&
          (outcome.statusCode === 409 || outcome.statusCode === 412)
        ) {
          const existingNameHint = 'existingName' in outcome ? outcome.existingName : null;
          const lookup = await findRemoteItemByNameInParent(
            ctx,
            currentParentId,
            activePayload.name.trim(),
            existingNameHint,
          );
          const abortOutcome = lookupAbortOrAuthOutcome(lookup);
          if (abortOutcome) {
            return abortOutcome;
          }
          const remote = lookup.kind === 'ok' ? lookup.value : null;
          return stageFileConflictOrSelfHeal(ctx, {
            conflictKind: outcome.statusCode === 412 ? 'version_conflict' : 'name_collision',
            localId: activePayload.localItemId,
            serverItem: remote,
            itemName: activePayload.name.trim(),
            parentId: currentParentId,
            mimeType: activePayload.mimeType,
            localBytes: bytes,
            localRelPath: activePayload.localRelPath,
            localContentText: activePayload.inlineTextContent,
            localContentSha256: activePayload.contentSha256,
            localByteSize: bytes.byteLength,
            localModifiedAt: activePayload.localModifiedAt,
            localDeviceName: activePayload.localDeviceName,
            statusCode: outcome.statusCode,
            conflictCode:
              outcome.statusCode === 412
                ? DRIVE_QUEUE_ERROR_CODES.VERSION_CONFLICT
                : DRIVE_QUEUE_ERROR_CODES.NAME_COLLISION,
            fallbackMessage: `“${activePayload.name.trim()}” already exists on the server.`,
            fallbackServerWriteEtag: outcome.currentEtag,
            projectionMeta: meta,
          });
        }

        return outcome;
      }
    },
    onSuccessCache: applyDriveReplaySuccessCache,
  };

  // 3. File Edit --------------------------------------------------------------
  const fileEditRule: PendingActionReplayRule<DriveFileEditPayload> = {
    action: DRIVE_PENDING_ACTIONS.FILE_EDIT,
    abortPassOnTransientOutage: true,
    description:
      'Saves Pending Changes to an existing Drive file with If-Match (chained write_etag) and Idempotency-Key.',
    lateReplayPolicy:
      'Chains the latest write_etag from prior queued steps on the same item. On 412 version_conflict, compares content_sha256 (or remote bytes) to self-heal identical edits.',
    conflictPolicy:
      'Genuine 412 version_conflict or 404 edit-vs-remote-delete stages a first-class conflict in Sync Issues with timestamps, attribution, open-to-compare, and Keep mine / Keep the server’s / Keep both.',
    execute: async (ctx) => {
      const persisted = await durableStore.getPendingChangeById(ctx.record.id);
      const payload = (persisted?.payload as DriveFileEditPayload | null) ?? ctx.record.payload;
      if (!payload?.itemId?.trim() || !payload.name?.trim()) {
        return {
          kind: 'permanent_failed',
          code: 'validation_failed',
          message: 'drive.file.edit requires itemId and name.',
        };
      }
      const itemResolved = await resolveItemServerId(payload.itemId);
      if (!itemResolved.ok) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.ITEM_NOT_CREATED,
          message: `“${payload.name}” was not created on the server yet.`,
        };
      }
      const serverId = itemResolved.serverId;
      const parentResolved = await resolveParentServerId(payload.parentId);
      if (!parentResolved.ok) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.PARENT_NOT_CREATED,
          message: `Parent folder for “${payload.name}” was not created on the server.`,
        };
      }
      const bytes = await readStagedUploadBytes(payload);
      if (!bytes) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.STAGED_FILE_MISSING,
          message: `The offline copy of “${payload.name}” is no longer available on this device.`,
        };
      }

      // Check whether the target file still exists on the server before replacing
      // (unless the User already resolved edit_vs_remote_delete with Keep mine).
      let currentName = payload.name.trim();
      let currentParentId = parentResolved.parentId;
      const link = await staging.getLink(payload.itemId);
      if (link?.name) {
        currentName = link.name;
      }
      if (
        link?.parentId !== undefined &&
        link.parentId !== null &&
        !isLocalDriveId(link.parentId)
      ) {
        currentParentId = link.parentId;
      }

      const meta = captureProjectionMeta();

      if (!payload.recreateIfDeleted) {
        const probeRes = await ctx.sendRequest(
          `/api/v1/drive/items/${encodeURIComponent(serverId)}?show_hidden=true`,
          {
            method: 'GET',
            includeIdempotencyKey: false,
            includeIfMatch: false,
          },
        );
        if (NOT_FOUND_STATUSES.has(probeRes.status)) {
          await probeRes.body?.cancel().catch(() => undefined);
          return stageFileConflictOrSelfHeal(ctx, {
            conflictKind: 'edit_vs_remote_delete',
            localId: payload.itemId,
            serverItem: null,
            itemName: currentName,
            parentId: currentParentId,
            mimeType: payload.mimeType,
            localBytes: bytes,
            localRelPath: payload.localRelPath,
            localContentText: payload.inlineTextContent,
            localContentSha256: payload.contentSha256,
            localByteSize: bytes.byteLength,
            localModifiedAt: payload.localModifiedAt,
            localDeviceName: payload.localDeviceName,
            statusCode: 404,
            conflictCode: DRIVE_QUEUE_ERROR_CODES.EDIT_VS_REMOTE_DELETE,
            fallbackMessage: `“${currentName}” was deleted on the server while you edited it offline.`,
            projectionMeta: meta,
          });
        }
        if (probeRes.ok) {
          const probeItem = parseRemoteDriveItem(await probeRes.json().catch(() => null));
          if (probeItem) {
            currentName = probeItem.name;
            currentParentId = probeItem.parentId;
          }
        } else {
          await probeRes.body?.cancel().catch(() => undefined);
        }
      }

      const writeEtag = await resolveChainedWriteEtag(
        payload.itemId,
        serverId,
        ctx.record.ifMatch ?? payload.baseWriteEtag,
        payload.forceOverwrite,
      );

      const collision: 'create_only' | 'replace' = payload.recreateIfDeleted
        ? 'create_only'
        : 'replace';
      const outcome = await uploadBytesToServer(ctx, {
        fileName: currentName,
        parentId: currentParentId,
        bytes,
        collision,
        ifMatch: collision === 'replace' ? writeEtag : null,
        tusUploadUrl: payload.tusUploadUrl,
        onTusUploadUrl: async (url, rotateKey) => {
          await durableStore.updatePendingChange(ctx.record.id, {
            payload: { ...payload, tusUploadUrl: url },
            ...(rotateKey ? { idempotencyKey: newIdempotencyKey() } : {}),
          });
        },
      });

      if (outcome.kind === 'succeeded') {
        const updated = parseRemoteDriveItem(outcome.data);
        const nextServerId = updated?.id ?? asTrimmedString(asRecord(outcome.data)?.id) ?? serverId;
        const nextWriteEtag =
          updated?.writeEtag ?? extractWriteEtagFromResponse(outcome.data, outcome.etag ?? null);
        const nextSha =
          updated?.contentSha256 ??
          extractContentSha256FromResponse(outcome.data) ??
          payload.contentSha256;
        await recordChainedItemState({
          localId: payload.itemId,
          serverId: nextServerId,
          kind: 'file',
          parentId: updated?.parentId ?? currentParentId,
          name: updated?.name ?? currentName,
          writeEtag: nextWriteEtag,
          contentSha256: nextSha,
        });
        await cleanupUnreferencedStagedFile(payload.localRelPath, ctx.record.id);
        const viaTus = 'viaTus' in outcome && outcome.viaTus === true;
        const fileEditParents = dedupeKnownParentIds([
          currentParentId,
          extractExplicitParentId(outcome.data),
        ]);
        return {
          kind: 'succeeded',
          statusCode: outcome.statusCode,
          etag: outcome.etag,
          data: viaTus
            ? makeRefetchDirective(nextServerId, meta, { affectedParentIds: fileEditParents })
            : makeItemOrRefetchDirective(outcome.data, nextServerId, meta, {
                affectedParentIds: fileEditParents,
              }),
        };
      }

      if (
        outcome.kind === 'permanent_failed' &&
        typeof outcome.statusCode === 'number' &&
        NOT_FOUND_STATUSES.has(outcome.statusCode)
      ) {
        return stageFileConflictOrSelfHeal(ctx, {
          conflictKind: 'edit_vs_remote_delete',
          localId: payload.itemId,
          serverItem: null,
          itemName: currentName,
          parentId: currentParentId,
          mimeType: payload.mimeType,
          localBytes: bytes,
          localRelPath: payload.localRelPath,
          localContentText: payload.inlineTextContent,
          localContentSha256: payload.contentSha256,
          localByteSize: bytes.byteLength,
          localModifiedAt: payload.localModifiedAt,
          localDeviceName: payload.localDeviceName,
          statusCode: outcome.statusCode,
          conflictCode: DRIVE_QUEUE_ERROR_CODES.EDIT_VS_REMOTE_DELETE,
          fallbackMessage: `“${currentName}” was deleted on the server while you edited it offline.`,
          projectionMeta: meta,
        });
      }

      if (
        outcome.kind === 'conflict' &&
        (outcome.statusCode === 412 || outcome.statusCode === 409)
      ) {
        const existingNameHint = 'existingName' in outcome ? outcome.existingName : null;
        let lookup = await fetchRemoteDriveItem(ctx, serverId);
        if (lookup.kind === 'not_found') {
          lookup = await findRemoteItemByNameInParent(
            ctx,
            currentParentId,
            currentName,
            existingNameHint,
          );
        }
        const abortOutcome = lookupAbortOrAuthOutcome(lookup);
        if (abortOutcome) {
          return abortOutcome;
        }
        const remote = lookup.kind === 'ok' ? lookup.value : null;
        if (outcome.statusCode === 412 && !payload.forceOverwrite) {
          const recovered = await tryRecoverPathEtagShift(ctx, {
            localId: payload.itemId,
            serverId,
            kind: 'file',
            baseContentSha256: payload.baseContentSha256,
            alreadyRecovered: payload.pathEtagRecovered,
            remote,
            markRecovered: async () => {
              await durableStore.updatePendingChange(ctx.record.id, {
                payload: { ...payload, pathEtagRecovered: true },
                idempotencyKey: newIdempotencyKey(),
              });
            },
          });
          if (recovered) {
            return recovered;
          }
        }
        return stageFileConflictOrSelfHeal(ctx, {
          conflictKind: outcome.statusCode === 412 ? 'version_conflict' : 'name_collision',
          localId: payload.itemId,
          serverItem: remote,
          itemName: currentName,
          parentId: currentParentId,
          mimeType: payload.mimeType,
          localBytes: bytes,
          localRelPath: payload.localRelPath,
          localContentText: payload.inlineTextContent,
          localContentSha256: payload.contentSha256,
          localByteSize: bytes.byteLength,
          localModifiedAt: payload.localModifiedAt,
          localDeviceName: payload.localDeviceName,
          statusCode: outcome.statusCode,
          conflictCode:
            outcome.statusCode === 412
              ? DRIVE_QUEUE_ERROR_CODES.VERSION_CONFLICT
              : DRIVE_QUEUE_ERROR_CODES.NAME_COLLISION,
          fallbackMessage: `“${currentName}” changed on another device while you were offline.`,
          fallbackServerWriteEtag: outcome.currentEtag,
          projectionMeta: meta,
        });
      }

      return outcome;
    },
    onSuccessCache: applyDriveReplaySuccessCache,
  };

  // 4. Item Rename ------------------------------------------------------------
  const itemRenameRule: PendingActionReplayRule<DriveItemRenamePayload> = {
    action: DRIVE_PENDING_ACTIONS.ITEM_RENAME,
    abortPassOnTransientOutage: true,
    description:
      'Renames a Drive item via PATCH /api/v1/drive/items/{id} with If-Match (chained write_etag) and Idempotency-Key, following S3 202 jobs durably.',
    lateReplayPolicy:
      'Substitutes resolved server IDs and chains the newly returned write_etag into subsequent queued steps on the item. Gated on drive_mutation_preconditions against older servers.',
    conflictPolicy:
      '412 version_conflict, 409 name collision, or 404 remote delete stages a Sync Issue with device attribution for Keep mine / Keep the server’s / Keep both.',
    execute: async (ctx) => {
      const capHold = checkStructuralCapability();
      if (capHold) {
        return capHold;
      }
      const persisted = await durableStore.getPendingChangeById(ctx.record.id);
      const current = (persisted?.payload as DriveItemRenamePayload | null) ?? ctx.record.payload;
      if (!current?.itemId?.trim() || !current.name?.trim()) {
        return {
          kind: 'permanent_failed',
          code: 'validation_failed',
          message: 'drive.item.rename requires itemId and name.',
        };
      }
      const itemResolved = await resolveItemServerId(current.itemId);
      if (!itemResolved.ok) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.ITEM_NOT_CREATED,
          message: `“${current.previousName}” was not created on the server yet.`,
        };
      }
      const serverId = itemResolved.serverId;

      const persistPayload = async (next: DriveItemRenamePayload) => {
        await durableStore.updatePendingChange(ctx.record.id, { payload: next });
      };

      const refreshChainedAfterS3Job = async () => {
        const refreshedLookup = await fetchRemoteDriveItem(ctx, serverId);
        const refreshed = refreshedLookup.kind === 'ok' ? refreshedLookup.value : null;
        await recordChainedItemState({
          localId: current.itemId,
          serverId,
          kind: current.kind,
          parentId: refreshed?.parentId ?? current.parentId ?? null,
          name: refreshed?.name ?? current.name.trim(),
          writeEtag: refreshed?.writeEtag ?? null,
          contentSha256: refreshed?.contentSha256 ?? null,
        });
      };

      const makeRenameJobOptions = (
        active: DriveItemRenamePayload,
        meta: DriveReplayProjectionMeta | null,
      ) => {
        const clearJobIdAndRotateKey = async () => {
          const { renameJobId: _gone, jobMissingRetries: _retries, ...rest } = active;
          await durableStore.updatePendingChange(ctx.record.id, {
            payload: rest,
            idempotencyKey: newIdempotencyKey(),
          });
        };

        return {
          pendingCode: DRIVE_QUEUE_ERROR_CODES.JOB_PENDING,
          pendingMessage: `Renaming “${active.previousName}”…`,
          failedFallbackMessage: `Renaming “${active.previousName}” failed on the server.`,
          currentMissingRetries: active.jobMissingRetries ?? 0,
          onJobMissingRetry: async (nextRetries: number) => {
            // Preserve renameJobId and Idempotency-Key across missing-job lookup retries.
            await durableStore.updatePendingChange(ctx.record.id, {
              payload: { ...active, jobMissingRetries: nextRetries },
            });
          },
          onJobMissingReconcile: async (): Promise<PendingReplayOutcome> => {
            const lookup = await fetchRemoteDriveItem(ctx, serverId);
            const abortOutcome = lookupAbortOrAuthOutcome(lookup);
            if (abortOutcome) {
              return abortOutcome;
            }
            if (lookup.kind === 'ok') {
              const remote = lookup.value;
              const targetApplied =
                remote.name === active.name.trim() &&
                (active.kind !== 'folder' || remote.kind === 'folder');
              if (targetApplied) {
                await recordChainedItemState({
                  localId: active.itemId,
                  serverId,
                  kind: active.kind,
                  parentId: remote.parentId ?? active.parentId ?? null,
                  name: remote.name,
                  writeEtag: remote.writeEtag,
                  contentSha256: remote.contentSha256,
                });
                return {
                  kind: 'succeeded',
                  statusCode: 200,
                  data: makeRefetchDirective(serverId, meta, {
                    isFolder: active.kind === 'folder',
                    affectedParentIds: await resolveKnownParentIds([
                      active.parentId,
                      ...(remote.parentId !== null ? [remote.parentId] : []),
                    ]),
                  }),
                  etag: remote.writeEtag,
                };
              }
            }
            await clearJobIdAndRotateKey();
            return {
              kind: 'permanent_failed',
              code: DRIVE_QUEUE_ERROR_CODES.JOB_FAILED,
              message: `Renaming “${active.previousName}” did not complete on the server.`,
            };
          },
          onSucceeded: refreshChainedAfterS3Job,
          resolveSucceededData: async () =>
            makeRefetchDirective(serverId, meta, {
              isFolder: active.kind === 'folder',
              affectedParentIds: await resolveKnownParentIds([active.parentId]),
            }),
          onJobFailed: async (lastError: string): Promise<PendingReplayOutcome> => {
            const lookup = await fetchRemoteDriveItem(ctx, serverId);
            const abortOutcome = lookupAbortOrAuthOutcome(lookup);
            if (abortOutcome) {
              return abortOutcome;
            }
            if (lookup.kind === 'not_found') {
              await clearJobIdAndRotateKey();
              return stageStructuralConflict(ctx, {
                conflictKind: 'edit_vs_remote_delete',
                itemId: serverId,
                preserveItemId: true,
                itemKind: active.kind,
                itemName: active.name.trim(),
                parentId: active.parentId,
                localModifiedAt: active.localModifiedAt,
                localDeviceName: active.localDeviceName,
                remote: null,
                statusCode: 404,
                code: DRIVE_QUEUE_ERROR_CODES.EDIT_VS_REMOTE_DELETE,
                message: `“${active.previousName}” was deleted on the server while you were offline.`,
              });
            }
            if (lookup.kind !== 'ok') {
              await clearJobIdAndRotateKey();
              return {
                kind: 'permanent_failed',
                code: DRIVE_QUEUE_ERROR_CODES.JOB_FAILED,
                message: lastError,
              };
            }
            const remote = lookup.value;
            const expectedEtag =
              active.kind === 'file'
                ? await resolveChainedWriteEtag(
                    active.itemId,
                    serverId,
                    ctx.record.ifMatch ?? active.expectedWriteEtag,
                    active.forceOverwrite,
                  )
                : null;
            const etagDiverged = Boolean(
              expectedEtag && remote.writeEtag && remote.writeEtag !== expectedEtag,
            );
            const nameDiverged =
              remote.name !== active.previousName && remote.name !== active.name.trim();
            if (etagDiverged || nameDiverged) {
              await clearJobIdAndRotateKey();
              const attribution = formatDriveAttributionLabel(
                remote.lastModifiedDeviceName,
                remote.lastModifiedSource,
              );
              return stageStructuralConflict(ctx, {
                conflictKind: 'version_conflict',
                itemId: serverId,
                preserveItemId: true,
                itemKind: active.kind,
                itemName: active.name.trim(),
                parentId: remote.parentId ?? active.parentId,
                localModifiedAt: active.localModifiedAt,
                localDeviceName: active.localDeviceName,
                remote,
                statusCode: 412,
                code: DRIVE_QUEUE_ERROR_CODES.VERSION_CONFLICT,
                message: `“${active.previousName}” was modified on ${attribution} before your rename synced.`,
              });
            }
            const resolvedActiveParent = await resolveParentServerId(
              remote.parentId ?? active.parentId ?? null,
            );
            const targetParentId = resolvedActiveParent.ok ? resolvedActiveParent.parentId : null;
            const collisionLookup = await findRemoteItemByNameInParent(
              ctx,
              targetParentId,
              active.name.trim(),
            );
            const collisionAbort = lookupAbortOrAuthOutcome(collisionLookup);
            if (collisionAbort) {
              return collisionAbort;
            }
            if (collisionLookup.kind === 'ok' && collisionLookup.value.id !== serverId) {
              await clearJobIdAndRotateKey();
              return stageStructuralConflict(ctx, {
                conflictKind: 'name_collision',
                itemId: serverId,
                preserveItemId: true,
                itemKind: active.kind,
                itemName: active.name.trim(),
                parentId: targetParentId,
                localModifiedAt: active.localModifiedAt,
                localDeviceName: active.localDeviceName,
                remote: collisionLookup.value,
                statusCode: 409,
                code: DRIVE_QUEUE_ERROR_CODES.NAME_COLLISION,
                message: `Another item named “${active.name.trim()}” already exists in this folder.`,
              });
            }
            await clearJobIdAndRotateKey();
            return {
              kind: 'permanent_failed',
              code: DRIVE_QUEUE_ERROR_CODES.JOB_FAILED,
              message: lastError,
            };
          },
        };
      };

      if (current.renameJobId) {
        const resumedMeta = captureProjectionMeta();
        return pollDriveS3Job(ctx, current.renameJobId, makeRenameJobOptions(current, resumedMeta));
      }

      let active = current;
      let activeIdempotencyKey = persisted?.idempotencyKey ?? ctx.record.idempotencyKey;

      for (;;) {
        const meta = captureProjectionMeta();
        const writeEtag =
          active.kind === 'file'
            ? await resolveChainedWriteEtag(
                active.itemId,
                serverId,
                active.expectedWriteEtag ?? ctx.record.ifMatch,
                active.forceOverwrite,
              )
            : null;

        const headers: Record<string, string> = {
          'Idempotency-Key': activeIdempotencyKey,
        };
        if (isStrongETag(writeEtag)) {
          headers['If-Match'] = writeEtag.trim();
        }

        const response = await ctx.sendRequest(
          `/api/v1/drive/items/${encodeURIComponent(serverId)}`,
          {
            method: 'PATCH',
            headers,
            includeIdempotencyKey: false,
            includeIfMatch: false,
            jsonBody: { name: active.name.trim() },
          },
        );

        if (NOT_FOUND_STATUSES.has(response.status)) {
          await response.body?.cancel().catch(() => undefined);
          return stageStructuralConflict(ctx, {
            conflictKind: 'edit_vs_remote_delete',
            itemId: serverId,
            itemKind: active.kind,
            itemName: active.name.trim(),
            parentId: active.parentId,
            localModifiedAt: active.localModifiedAt,
            localDeviceName: active.localDeviceName,
            remote: null,
            statusCode: response.status,
            code: DRIVE_QUEUE_ERROR_CODES.EDIT_VS_REMOTE_DELETE,
            message: `“${active.previousName}” was deleted on the server while you were offline.`,
          });
        }

        const outcome = await classifyUploadConflictOrOutcome(response, ctx.nowMs());
        if (outcome.kind === 'succeeded') {
          if (response.status === 202) {
            const jobId = asTrimmedString(asRecord(outcome.data)?.job_id);
            if (!jobId) {
              return {
                kind: 'permanent_failed',
                code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
                message: 'Server accepted the rename but returned no job to follow.',
              };
            }
            const withJob: DriveItemRenamePayload = {
              ...active,
              renameJobId: jobId,
              jobMissingRetries: 0,
            };
            await persistPayload(withJob);
            return pollDriveS3Job(ctx, jobId, makeRenameJobOptions(withJob, meta));
          }
          const renamed = parseRemoteDriveItem(outcome.data);
          const nextWriteEtag =
            renamed?.writeEtag ?? extractWriteEtagFromResponse(outcome.data, outcome.etag ?? null);
          await recordChainedItemState({
            localId: active.itemId,
            serverId,
            kind: active.kind,
            parentId: renamed?.parentId ?? active.parentId ?? null,
            name: renamed?.name ?? active.name.trim(),
            writeEtag: nextWriteEtag,
            contentSha256: renamed?.contentSha256 ?? null,
          });
          return {
            ...outcome,
            data: makeItemOrRefetchDirective(outcome.data, serverId, meta, {
              isFolder: active.kind === 'folder',
              affectedParentIds: await resolveKnownParentIds([
                active.parentId,
                extractExplicitParentId(outcome.data),
              ]),
            }),
          };
        }

        if (
          outcome.kind === 'conflict' &&
          outcome.statusCode === 409 &&
          active.conflictCopy &&
          active.conflictCopy.attempt + 1 < DRIVE_MAX_CONFLICT_COPY_ATTEMPTS
        ) {
          const nextAttempt = active.conflictCopy.attempt + 1;
          const nextName = formatDriveConflictCopyName(
            active.conflictCopy.baseName,
            active.conflictCopy.deviceName,
            active.conflictCopy.dateIso,
            nextAttempt,
          );
          const nextKey = newIdempotencyKey();
          active = {
            ...active,
            name: nextName,
            conflictCopy: {
              ...active.conflictCopy,
              attempt: nextAttempt,
            },
          };
          activeIdempotencyKey = nextKey;
          await durableStore.updatePendingChange(ctx.record.id, {
            payload: active,
            idempotencyKey: nextKey,
          });
          continue;
        }

        if (
          outcome.kind === 'conflict' &&
          (outcome.statusCode === 412 || outcome.statusCode === 409)
        ) {
          if (outcome.statusCode === 409) {
            let targetParentId: string | null = null;
            if (active.parentId !== undefined) {
              const resolvedParent = await resolveParentServerId(active.parentId);
              targetParentId = resolvedParent.ok ? resolvedParent.parentId : null;
            } else {
              const sourceLookup = await fetchRemoteDriveItem(ctx, serverId);
              const sourceAbort = lookupAbortOrAuthOutcome(sourceLookup);
              if (sourceAbort) {
                return sourceAbort;
              }
              if (sourceLookup.kind === 'ok') {
                targetParentId = sourceLookup.value.parentId;
              }
            }
            const existingNameHint = 'existingName' in outcome ? outcome.existingName : null;
            const collisionLookup = await findRemoteItemByNameInParent(
              ctx,
              targetParentId,
              active.name.trim(),
              existingNameHint,
            );
            const collisionAbort = lookupAbortOrAuthOutcome(collisionLookup);
            if (collisionAbort) {
              return collisionAbort;
            }
            const colliding = collisionLookup.kind === 'ok' ? collisionLookup.value : null;
            return stageStructuralConflict(ctx, {
              conflictKind: 'name_collision',
              itemId: serverId,
              preserveItemId: true,
              itemKind: active.kind,
              itemName: active.name.trim(),
              parentId: targetParentId,
              localModifiedAt: active.localModifiedAt,
              localDeviceName: active.localDeviceName,
              remote: colliding,
              fallbackServerWriteEtag: outcome.currentEtag,
              statusCode: 409,
              code: DRIVE_QUEUE_ERROR_CODES.NAME_COLLISION,
              message: `Another item named “${active.name.trim()}” already exists in this folder.`,
            });
          }

          const lookup = await fetchRemoteDriveItem(ctx, serverId);
          const abortOutcome = lookupAbortOrAuthOutcome(lookup);
          if (abortOutcome) {
            return abortOutcome;
          }
          const remote = lookup.kind === 'ok' ? lookup.value : null;
          if (!active.forceOverwrite) {
            const recovered = await tryRecoverPathEtagShift(ctx, {
              localId: active.itemId,
              serverId,
              kind: active.kind,
              baseContentSha256: active.baseContentSha256,
              alreadyRecovered: active.pathEtagRecovered,
              remote,
              markRecovered: async () => {
                await durableStore.updatePendingChange(ctx.record.id, {
                  payload: { ...active, pathEtagRecovered: true },
                  idempotencyKey: newIdempotencyKey(),
                });
              },
            });
            if (recovered) {
              return recovered;
            }
          }
          const attribution = remote
            ? formatDriveAttributionLabel(remote.lastModifiedDeviceName, remote.lastModifiedSource)
            : null;
          return stageStructuralConflict(ctx, {
            conflictKind: 'version_conflict',
            itemId: serverId,
            preserveItemId: true,
            itemKind: active.kind,
            itemName: active.name.trim(),
            parentId: remote?.parentId ?? active.parentId,
            localModifiedAt: active.localModifiedAt,
            localDeviceName: active.localDeviceName,
            remote,
            fallbackServerWriteEtag: outcome.currentEtag,
            statusCode: 412,
            code: DRIVE_QUEUE_ERROR_CODES.VERSION_CONFLICT,
            message: attribution
              ? `“${active.previousName}” was modified on ${attribution} before your rename synced.`
              : `“${active.previousName}” changed on the server before your rename synced.`,
          });
        }

        return outcome;
      }
    },
    onSuccessCache: applyDriveReplaySuccessCache,
  };

  // 5. Item Move --------------------------------------------------------------
  const itemMoveRule: PendingActionReplayRule<DriveItemMovePayload> = {
    action: DRIVE_PENDING_ACTIONS.ITEM_MOVE,
    abortPassOnTransientOutage: true,
    description:
      'Moves a Drive item via POST /api/v1/drive/items/transfer with expected_write_etag and Idempotency-Key, waiting on S3 202 jobs before dependent steps run.',
    lateReplayPolicy:
      'Substitutes resolved server IDs for both itemId and destinationId and chains the updated write_etag into subsequent queued steps. Gated on drive_mutation_preconditions.',
    conflictPolicy:
      '412 version_conflict, 409 name collision, or 404 remote delete stages a Sync Issue with device attribution.',
    execute: async (ctx) => {
      const capHold = checkStructuralCapability();
      if (capHold) {
        return capHold;
      }
      const persisted = await durableStore.getPendingChangeById(ctx.record.id);
      const current = (persisted?.payload as DriveItemMovePayload | null) ?? ctx.record.payload;
      if (!current?.itemId?.trim()) {
        return {
          kind: 'permanent_failed',
          code: 'validation_failed',
          message: 'drive.item.move requires itemId.',
        };
      }
      const itemResolved = await resolveItemServerId(current.itemId);
      if (!itemResolved.ok) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.ITEM_NOT_CREATED,
          message: `“${current.name}” was not created on the server yet.`,
        };
      }
      const serverId = itemResolved.serverId;

      const destResolved = await resolveParentServerId(current.destinationId);
      if (!destResolved.ok) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.PARENT_NOT_CREATED,
          message: `Destination folder for “${current.name}” was not created on the server.`,
        };
      }

      const persistPayload = async (next: DriveItemMovePayload) => {
        await durableStore.updatePendingChange(ctx.record.id, { payload: next });
      };

      const refreshChainedAfterS3Job = async () => {
        const refreshedLookup = await fetchRemoteDriveItem(ctx, serverId);
        const refreshed = refreshedLookup.kind === 'ok' ? refreshedLookup.value : null;
        await recordChainedItemState({
          localId: current.itemId,
          serverId,
          kind: current.kind,
          parentId: refreshed?.parentId ?? destResolved.parentId,
          name: refreshed?.name ?? current.name,
          writeEtag: refreshed?.writeEtag ?? null,
          contentSha256: refreshed?.contentSha256 ?? null,
        });
      };

      const makeMoveJobOptions = (
        active: DriveItemMovePayload,
        meta: DriveReplayProjectionMeta | null,
      ) => {
        const clearJobIdAndRotateKey = async () => {
          const { moveJobId: _gone, jobMissingRetries: _retries, ...rest } = active;
          await durableStore.updatePendingChange(ctx.record.id, {
            payload: rest,
            idempotencyKey: newIdempotencyKey(),
          });
        };

        return {
          pendingCode: DRIVE_QUEUE_ERROR_CODES.JOB_PENDING,
          pendingMessage: `Moving “${active.name}”…`,
          failedFallbackMessage: `Moving “${active.name}” failed on the server.`,
          currentMissingRetries: active.jobMissingRetries ?? 0,
          onJobMissingRetry: async (nextRetries: number) => {
            await durableStore.updatePendingChange(ctx.record.id, {
              payload: { ...active, jobMissingRetries: nextRetries },
            });
          },
          onJobMissingReconcile: async (): Promise<PendingReplayOutcome> => {
            const lookup = await fetchRemoteDriveItem(ctx, serverId);
            const abortOutcome = lookupAbortOrAuthOutcome(lookup);
            if (abortOutcome) {
              return abortOutcome;
            }
            if (lookup.kind === 'ok') {
              const remote = lookup.value;
              const targetApplied =
                (remote.parentId ?? null) === (destResolved.parentId ?? null) &&
                (active.kind !== 'folder' || remote.kind === 'folder');
              if (targetApplied) {
                await recordChainedItemState({
                  localId: active.itemId,
                  serverId,
                  kind: active.kind,
                  parentId: remote.parentId ?? destResolved.parentId,
                  name: remote.name,
                  writeEtag: remote.writeEtag,
                  contentSha256: remote.contentSha256,
                });
                return {
                  kind: 'succeeded',
                  statusCode: 200,
                  data: makeRefetchDirective(serverId, meta, {
                    isFolder: active.kind === 'folder',
                    affectedParentIds: await resolveKnownParentIds([
                      active.sourceParentId,
                      destResolved.parentId,
                      ...(remote.parentId !== null ? [remote.parentId] : []),
                    ]),
                  }),
                  etag: remote.writeEtag,
                };
              }
            }
            await clearJobIdAndRotateKey();
            return {
              kind: 'permanent_failed',
              code: DRIVE_QUEUE_ERROR_CODES.JOB_FAILED,
              message: `Moving “${active.name}” did not complete on the server.`,
            };
          },
          onSucceeded: refreshChainedAfterS3Job,
          resolveSucceededData: async () =>
            makeRefetchDirective(serverId, meta, {
              isFolder: active.kind === 'folder',
              affectedParentIds: await resolveKnownParentIds([
                active.sourceParentId,
                destResolved.parentId,
              ]),
            }),
          onJobFailed: async (lastError: string): Promise<PendingReplayOutcome> => {
            const lookup = await fetchRemoteDriveItem(ctx, serverId);
            const abortOutcome = lookupAbortOrAuthOutcome(lookup);
            if (abortOutcome) {
              return abortOutcome;
            }
            if (lookup.kind === 'not_found') {
              await clearJobIdAndRotateKey();
              return stageStructuralConflict(ctx, {
                conflictKind: 'edit_vs_remote_delete',
                itemId: serverId,
                preserveItemId: true,
                itemKind: active.kind,
                itemName: active.name,
                parentId: destResolved.parentId,
                localModifiedAt: active.localModifiedAt,
                localDeviceName: active.localDeviceName,
                remote: null,
                statusCode: 404,
                code: DRIVE_QUEUE_ERROR_CODES.EDIT_VS_REMOTE_DELETE,
                message: `“${active.name}” was deleted on the server while you were offline.`,
              });
            }
            if (lookup.kind !== 'ok') {
              await clearJobIdAndRotateKey();
              return {
                kind: 'permanent_failed',
                code: DRIVE_QUEUE_ERROR_CODES.JOB_FAILED,
                message: lastError,
              };
            }
            const remote = lookup.value;
            const expectedEtag =
              active.kind === 'file'
                ? await resolveChainedWriteEtag(
                    active.itemId,
                    serverId,
                    ctx.record.ifMatch ?? active.expectedWriteEtag,
                    active.forceOverwrite,
                  )
                : null;
            if (expectedEtag && remote.writeEtag && remote.writeEtag !== expectedEtag) {
              await clearJobIdAndRotateKey();
              const attribution = formatDriveAttributionLabel(
                remote.lastModifiedDeviceName,
                remote.lastModifiedSource,
              );
              return stageStructuralConflict(ctx, {
                conflictKind: 'move_conflict',
                itemId: serverId,
                preserveItemId: true,
                itemKind: active.kind,
                itemName: active.name,
                parentId: destResolved.parentId,
                localModifiedAt: active.localModifiedAt,
                localDeviceName: active.localDeviceName,
                remote,
                statusCode: 412,
                code: DRIVE_QUEUE_ERROR_CODES.MOVE_CONFLICT,
                message: `“${active.name}” was modified on ${attribution} before your move synced.`,
              });
            }
            const collisionLookup = await findRemoteItemByNameInParent(
              ctx,
              destResolved.parentId,
              active.name,
            );
            const collisionAbort = lookupAbortOrAuthOutcome(collisionLookup);
            if (collisionAbort) {
              return collisionAbort;
            }
            if (collisionLookup.kind === 'ok' && collisionLookup.value.id !== serverId) {
              await clearJobIdAndRotateKey();
              return stageStructuralConflict(ctx, {
                conflictKind: 'name_collision',
                itemId: serverId,
                preserveItemId: true,
                itemKind: active.kind,
                itemName: active.name,
                parentId: destResolved.parentId,
                localModifiedAt: active.localModifiedAt,
                localDeviceName: active.localDeviceName,
                remote: collisionLookup.value,
                statusCode: 409,
                code: DRIVE_QUEUE_ERROR_CODES.NAME_COLLISION,
                message: `Another item named “${active.name}” already exists in the destination folder.`,
              });
            }
            await clearJobIdAndRotateKey();
            return {
              kind: 'permanent_failed',
              code: DRIVE_QUEUE_ERROR_CODES.JOB_FAILED,
              message: lastError,
            };
          },
        };
      };

      if (current.moveJobId) {
        const resumedMeta = captureProjectionMeta();
        return pollDriveS3Job(ctx, current.moveJobId, makeMoveJobOptions(current, resumedMeta));
      }

      let active = current;
      let activeIdempotencyKey = persisted?.idempotencyKey ?? ctx.record.idempotencyKey;

      const makeConflictRenameJobOptions = (renameActive: DriveItemMovePayload) => {
        const clearRenameJobAndRotateKey = async () => {
          const { conflictRenameJobId: _gone, jobMissingRetries: _retries, ...rest } = renameActive;
          const nextKey = newIdempotencyKey();
          active = rest;
          activeIdempotencyKey = nextKey;
          await durableStore.updatePendingChange(ctx.record.id, {
            payload: rest,
            idempotencyKey: nextKey,
          });
        };

        return {
          pendingCode: DRIVE_QUEUE_ERROR_CODES.JOB_PENDING,
          pendingMessage: `Renaming “${renameActive.name}” before moving…`,
          failedFallbackMessage: `Renaming “${renameActive.name}” failed on the server.`,
          currentMissingRetries: renameActive.jobMissingRetries ?? 0,
          onJobMissingRetry: async (nextRetries: number) => {
            await durableStore.updatePendingChange(ctx.record.id, {
              payload: { ...renameActive, jobMissingRetries: nextRetries },
            });
          },
          onJobMissingReconcile: async (): Promise<PendingReplayOutcome> => {
            const lookup = await fetchRemoteDriveItem(ctx, serverId);
            const abortOutcome = lookupAbortOrAuthOutcome(lookup);
            if (abortOutcome) {
              return abortOutcome;
            }
            if (lookup.kind === 'ok' && lookup.value.name === renameActive.name.trim()) {
              await recordChainedItemState({
                localId: renameActive.itemId,
                serverId,
                kind: renameActive.kind,
                parentId: lookup.value.parentId ?? renameActive.sourceParentId ?? null,
                name: lookup.value.name,
                writeEtag: lookup.value.writeEtag,
                contentSha256: lookup.value.contentSha256,
              });
              const nextKey = newIdempotencyKey();
              const {
                conflictRenameJobId: _gone,
                jobMissingRetries: _retries,
                ...rest
              } = renameActive;
              active = {
                ...rest,
                name: lookup.value.name,
                expectedWriteEtag: lookup.value.writeEtag ?? renameActive.expectedWriteEtag,
                forceOverwrite: false,
                conflictRenamePending: false,
              };
              activeIdempotencyKey = nextKey;
              await durableStore.updatePendingChange(ctx.record.id, {
                payload: active,
                idempotencyKey: nextKey,
              });
              return { kind: 'succeeded', statusCode: 200, data: lookup.value };
            }
            await clearRenameJobAndRotateKey();
            return {
              kind: 'permanent_failed',
              code: DRIVE_QUEUE_ERROR_CODES.JOB_FAILED,
              message: `Renaming “${renameActive.name}” did not complete on the server.`,
            };
          },
          onSucceeded: async () => {
            const refreshedLookup = await fetchRemoteDriveItem(ctx, serverId);
            const refreshed = refreshedLookup.kind === 'ok' ? refreshedLookup.value : null;
            await recordChainedItemState({
              localId: renameActive.itemId,
              serverId,
              kind: renameActive.kind,
              parentId: refreshed?.parentId ?? renameActive.sourceParentId ?? null,
              name: refreshed?.name ?? renameActive.name.trim(),
              writeEtag: refreshed?.writeEtag ?? null,
              contentSha256: refreshed?.contentSha256 ?? null,
            });
            const nextKey = newIdempotencyKey();
            const {
              conflictRenameJobId: _gone,
              jobMissingRetries: _retries,
              ...rest
            } = renameActive;
            active = {
              ...rest,
              name: refreshed?.name ?? renameActive.name.trim(),
              expectedWriteEtag: refreshed?.writeEtag ?? renameActive.expectedWriteEtag,
              forceOverwrite: false,
              conflictRenamePending: false,
            };
            activeIdempotencyKey = nextKey;
            await durableStore.updatePendingChange(ctx.record.id, {
              payload: active,
              idempotencyKey: nextKey,
            });
          },
          onJobFailed: async (lastError: string): Promise<PendingReplayOutcome> => {
            await clearRenameJobAndRotateKey();
            return {
              kind: 'permanent_failed',
              code: DRIVE_QUEUE_ERROR_CODES.JOB_FAILED,
              message: lastError,
            };
          },
        };
      };

      for (;;) {
        const meta = captureProjectionMeta();
        // Step 1 (Keep both on ITEM_MOVE): rename the source item to its conflict-copy
        // name first (with source item's write_etag), then chain the returned write_etag
        // into Step 2 (transfer move).
        if (active.conflictRenamePending) {
          if (active.conflictRenameJobId) {
            const renamePoll = await pollDriveS3Job(
              ctx,
              active.conflictRenameJobId,
              makeConflictRenameJobOptions(active),
            );
            if (renamePoll.kind !== 'succeeded') {
              return renamePoll;
            }
          } else {
            const renameWriteEtag =
              active.kind === 'file'
                ? await resolveChainedWriteEtag(
                    active.itemId,
                    serverId,
                    active.expectedWriteEtag ?? ctx.record.ifMatch,
                    active.forceOverwrite,
                  )
                : null;
            const renameHeaders: Record<string, string> = {
              'Idempotency-Key': activeIdempotencyKey,
            };
            if (isStrongETag(renameWriteEtag)) {
              renameHeaders['If-Match'] = renameWriteEtag.trim();
            }

            const renameRes = await ctx.sendRequest(
              `/api/v1/drive/items/${encodeURIComponent(serverId)}`,
              {
                method: 'PATCH',
                headers: renameHeaders,
                includeIdempotencyKey: false,
                includeIfMatch: false,
                jsonBody: { name: active.name.trim() },
              },
            );

            if (NOT_FOUND_STATUSES.has(renameRes.status)) {
              await renameRes.body?.cancel().catch(() => undefined);
              return stageStructuralConflict(ctx, {
                conflictKind: 'edit_vs_remote_delete',
                itemId: serverId,
                itemKind: active.kind,
                itemName: active.name.trim(),
                parentId: destResolved.parentId,
                localModifiedAt: active.localModifiedAt,
                localDeviceName: active.localDeviceName,
                remote: null,
                statusCode: renameRes.status,
                code: DRIVE_QUEUE_ERROR_CODES.EDIT_VS_REMOTE_DELETE,
                message: `“${active.name}” was deleted on the server while you were offline.`,
              });
            }

            const renameOutcome = await classifyUploadConflictOrOutcome(renameRes, ctx.nowMs());
            if (renameOutcome.kind === 'succeeded') {
              if (renameRes.status === 202) {
                const jobId = asTrimmedString(asRecord(renameOutcome.data)?.job_id);
                if (!jobId) {
                  return {
                    kind: 'permanent_failed',
                    code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
                    message: 'Server accepted the rename but returned no job to follow.',
                  };
                }
                active = {
                  ...active,
                  conflictRenameJobId: jobId,
                  jobMissingRetries: 0,
                };
                await persistPayload(active);
                const renamePoll = await pollDriveS3Job(
                  ctx,
                  jobId,
                  makeConflictRenameJobOptions(active),
                );
                if (renamePoll.kind !== 'succeeded') {
                  return renamePoll;
                }
              } else {
                const renamed = parseRemoteDriveItem(renameOutcome.data);
                const nextWriteEtag =
                  renamed?.writeEtag ??
                  extractWriteEtagFromResponse(renameOutcome.data, renameOutcome.etag ?? null);
                await recordChainedItemState({
                  localId: active.itemId,
                  serverId,
                  kind: active.kind,
                  parentId: renamed?.parentId ?? active.sourceParentId ?? null,
                  name: renamed?.name ?? active.name.trim(),
                  writeEtag: nextWriteEtag,
                  contentSha256: renamed?.contentSha256 ?? null,
                });
                const moveKey = newIdempotencyKey();
                active = {
                  ...active,
                  name: renamed?.name ?? active.name.trim(),
                  expectedWriteEtag: nextWriteEtag ?? active.expectedWriteEtag,
                  forceOverwrite: false,
                  conflictRenamePending: false,
                  conflictRenameJobId: undefined,
                };
                activeIdempotencyKey = moveKey;
                await durableStore.updatePendingChange(ctx.record.id, {
                  payload: active,
                  idempotencyKey: moveKey,
                });
              }
            } else if (
              renameOutcome.kind === 'conflict' &&
              renameOutcome.statusCode === 409 &&
              active.conflictCopy &&
              active.conflictCopy.attempt + 1 < DRIVE_MAX_CONFLICT_COPY_ATTEMPTS
            ) {
              const nextAttempt = active.conflictCopy.attempt + 1;
              const nextName = formatDriveConflictCopyName(
                active.conflictCopy.baseName,
                active.conflictCopy.deviceName,
                active.conflictCopy.dateIso,
                nextAttempt,
              );
              const nextKey = newIdempotencyKey();
              active = {
                ...active,
                name: nextName,
                conflictCopy: {
                  ...active.conflictCopy,
                  attempt: nextAttempt,
                },
              };
              activeIdempotencyKey = nextKey;
              await durableStore.updatePendingChange(ctx.record.id, {
                payload: active,
                idempotencyKey: nextKey,
              });
              continue;
            } else if (
              renameOutcome.kind === 'conflict' &&
              (renameOutcome.statusCode === 412 || renameOutcome.statusCode === 409)
            ) {
              if (renameOutcome.statusCode === 409) {
                const resolvedSourceParent = await resolveParentServerId(
                  active.sourceParentId ?? null,
                );
                const sourceParentId = resolvedSourceParent.ok
                  ? resolvedSourceParent.parentId
                  : null;
                const existingNameHint =
                  'existingName' in renameOutcome ? renameOutcome.existingName : null;
                const collisionLookup = await findRemoteItemByNameInParent(
                  ctx,
                  sourceParentId,
                  active.name.trim(),
                  existingNameHint,
                );
                const collisionAbort = lookupAbortOrAuthOutcome(collisionLookup);
                if (collisionAbort) {
                  return collisionAbort;
                }
                const colliding = collisionLookup.kind === 'ok' ? collisionLookup.value : null;
                return stageStructuralConflict(ctx, {
                  conflictKind: 'name_collision',
                  itemId: serverId,
                  preserveItemId: true,
                  itemKind: active.kind,
                  itemName: active.name.trim(),
                  parentId: sourceParentId,
                  localModifiedAt: active.localModifiedAt,
                  localDeviceName: active.localDeviceName,
                  remote: colliding,
                  fallbackServerWriteEtag: renameOutcome.currentEtag,
                  statusCode: 409,
                  code: DRIVE_QUEUE_ERROR_CODES.NAME_COLLISION,
                  message: `Another item named “${active.name.trim()}” already exists in this folder.`,
                });
              }
              const lookup = await fetchRemoteDriveItem(ctx, serverId);
              const abortOutcome = lookupAbortOrAuthOutcome(lookup);
              if (abortOutcome) {
                return abortOutcome;
              }
              const remote = lookup.kind === 'ok' ? lookup.value : null;
              return stageStructuralConflict(ctx, {
                conflictKind: 'move_conflict',
                itemId: serverId,
                preserveItemId: true,
                itemKind: active.kind,
                itemName: active.name.trim(),
                parentId: destResolved.parentId,
                localModifiedAt: active.localModifiedAt,
                localDeviceName: active.localDeviceName,
                remote,
                fallbackServerWriteEtag: renameOutcome.currentEtag,
                statusCode: 412,
                code: DRIVE_QUEUE_ERROR_CODES.MOVE_CONFLICT,
                message: `“${active.name.trim()}” changed on the server before your move synced.`,
              });
            } else {
              return renameOutcome;
            }
          }
        }

        // Step 2: Execute the move (`POST /api/v1/drive/items/transfer`).
        const writeEtag =
          active.kind === 'file'
            ? await resolveChainedWriteEtag(
                active.itemId,
                serverId,
                active.expectedWriteEtag ?? ctx.record.ifMatch,
                active.forceOverwrite,
              )
            : null;

        const body: Record<string, unknown> = {
          operation: 'move',
          item_ids: [serverId],
          ...(destResolved.parentId ? { destination_id: destResolved.parentId } : {}),
          ...(isStrongETag(writeEtag)
            ? { expected_write_etag: { [serverId]: writeEtag.trim() } }
            : {}),
        };

        const response = await ctx.sendRequest('/api/v1/drive/items/transfer', {
          method: 'POST',
          headers: { 'Idempotency-Key': activeIdempotencyKey },
          includeIdempotencyKey: false,
          includeIfMatch: false,
          jsonBody: body,
        });

        if (NOT_FOUND_STATUSES.has(response.status)) {
          await response.body?.cancel().catch(() => undefined);
          return stageStructuralConflict(ctx, {
            conflictKind: 'edit_vs_remote_delete',
            itemId: serverId,
            itemKind: active.kind,
            itemName: active.name,
            parentId: destResolved.parentId,
            localModifiedAt: active.localModifiedAt,
            localDeviceName: active.localDeviceName,
            remote: null,
            statusCode: response.status,
            code: DRIVE_QUEUE_ERROR_CODES.EDIT_VS_REMOTE_DELETE,
            message: `“${active.name}” or its destination folder was deleted on the server while you were offline.`,
          });
        }

        const outcome = await classifyUploadConflictOrOutcome(response, ctx.nowMs());
        if (outcome.kind === 'succeeded') {
          if (response.status === 202) {
            const jobId = asTrimmedString(asRecord(outcome.data)?.job_id);
            if (!jobId) {
              return {
                kind: 'permanent_failed',
                code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
                message: 'Server accepted the move but returned no job to follow.',
              };
            }
            const withJob: DriveItemMovePayload = {
              ...active,
              moveJobId: jobId,
              jobMissingRetries: 0,
            };
            await persistPayload(withJob);
            return pollDriveS3Job(ctx, jobId, makeMoveJobOptions(withJob, meta));
          }
          const items = Array.isArray(asRecord(outcome.data)?.items)
            ? (asRecord(outcome.data)!.items as unknown[])
            : [];
          const matchingRawItem =
            items.find((entry) => asTrimmedString(asRecord(entry)?.id) === serverId) ??
            (items.length === 1 ? items[0] : null);
          const moved = parseRemoteDriveItem(matchingRawItem);
          await recordChainedItemState({
            localId: active.itemId,
            serverId,
            kind: active.kind,
            parentId: moved?.parentId ?? destResolved.parentId,
            name: moved?.name ?? active.name,
            writeEtag: moved?.writeEtag ?? null,
            contentSha256: moved?.contentSha256 ?? null,
          });
          return {
            ...outcome,
            data: makeItemOrRefetchDirective(matchingRawItem, serverId, meta, {
              isFolder: active.kind === 'folder',
              affectedParentIds: await resolveKnownParentIds([
                active.sourceParentId,
                destResolved.parentId,
                extractExplicitParentId(matchingRawItem),
              ]),
            }),
          };
        }

        if (
          outcome.kind === 'conflict' &&
          outcome.statusCode === 409 &&
          active.conflictCopy &&
          active.conflictCopy.attempt + 1 < DRIVE_MAX_CONFLICT_COPY_ATTEMPTS
        ) {
          const nextAttempt = active.conflictCopy.attempt + 1;
          const nextName = formatDriveConflictCopyName(
            active.conflictCopy.baseName,
            active.conflictCopy.deviceName,
            active.conflictCopy.dateIso,
            nextAttempt,
          );
          const nextKey = newIdempotencyKey();
          active = {
            ...active,
            name: nextName,
            conflictCopy: {
              ...active.conflictCopy,
              attempt: nextAttempt,
            },
            conflictRenamePending: true,
            conflictRenameJobId: undefined,
            moveJobId: undefined,
          };
          activeIdempotencyKey = nextKey;
          await durableStore.updatePendingChange(ctx.record.id, {
            payload: active,
            idempotencyKey: nextKey,
          });
          continue;
        }

        if (
          outcome.kind === 'conflict' &&
          (outcome.statusCode === 412 || outcome.statusCode === 409)
        ) {
          if (outcome.statusCode === 409) {
            const existingNameHint = 'existingName' in outcome ? outcome.existingName : null;
            const collisionLookup = await findRemoteItemByNameInParent(
              ctx,
              destResolved.parentId,
              active.name,
              existingNameHint,
            );
            const collisionAbort = lookupAbortOrAuthOutcome(collisionLookup);
            if (collisionAbort) {
              return collisionAbort;
            }
            const colliding = collisionLookup.kind === 'ok' ? collisionLookup.value : null;
            return stageStructuralConflict(ctx, {
              conflictKind: 'name_collision',
              itemId: serverId,
              preserveItemId: true,
              itemKind: active.kind,
              itemName: active.name,
              parentId: destResolved.parentId,
              localModifiedAt: active.localModifiedAt,
              localDeviceName: active.localDeviceName,
              remote: colliding,
              fallbackServerWriteEtag: outcome.currentEtag,
              statusCode: 409,
              code: DRIVE_QUEUE_ERROR_CODES.NAME_COLLISION,
              message: `Another item named “${active.name}” already exists in the destination folder.`,
            });
          }

          const lookup = await fetchRemoteDriveItem(ctx, serverId);
          const abortOutcome = lookupAbortOrAuthOutcome(lookup);
          if (abortOutcome) {
            return abortOutcome;
          }
          const remote = lookup.kind === 'ok' ? lookup.value : null;
          if (!active.forceOverwrite) {
            const recovered = await tryRecoverPathEtagShift(ctx, {
              localId: active.itemId,
              serverId,
              kind: active.kind,
              baseContentSha256: active.baseContentSha256,
              alreadyRecovered: active.pathEtagRecovered,
              remote,
              markRecovered: async () => {
                await durableStore.updatePendingChange(ctx.record.id, {
                  payload: { ...active, pathEtagRecovered: true },
                  idempotencyKey: newIdempotencyKey(),
                });
              },
            });
            if (recovered) {
              return recovered;
            }
          }
          const attribution = remote
            ? formatDriveAttributionLabel(remote.lastModifiedDeviceName, remote.lastModifiedSource)
            : null;
          return stageStructuralConflict(ctx, {
            conflictKind: 'move_conflict',
            itemId: serverId,
            preserveItemId: true,
            itemKind: active.kind,
            itemName: active.name,
            parentId: destResolved.parentId,
            localModifiedAt: active.localModifiedAt,
            localDeviceName: active.localDeviceName,
            remote,
            fallbackServerWriteEtag: outcome.currentEtag,
            statusCode: 412,
            code: DRIVE_QUEUE_ERROR_CODES.MOVE_CONFLICT,
            message: attribution
              ? `“${active.name}” was modified on ${attribution} before your move synced.`
              : `“${active.name}” changed on the server before your move synced.`,
          });
        }

        return outcome;
      }
    },
    onSuccessCache: applyDriveReplaySuccessCache,
  };

  // 6. Item Trash (Trash-only delete; never permanent delete) -----------------
  const trashRule: PendingActionReplayRule<DriveItemTrashPayload> = {
    action: DRIVE_PENDING_ACTIONS.ITEM_TRASH,
    abortPassOnTransientOutage: true,
    description:
      'Moves a Drive file or folder to Trash via POST /api/v1/drive/trash (with expected_write_etag and Idempotency-Key) after re-checking POST /api/v1/drive/trash/impact on reconnect.',
    lateReplayPolicy:
      'Re-checks /api/v1/drive/trash/impact before trashing so Share Links created while offline are never silently revoked. Follows S3 202 jobs durably without double-POSTing.',
    conflictPolicy:
      'New active Share Links hold in waiting_user with Delete anyway or Keep item. 412 version_conflict holds in Sync Issues with device attribution so another device’s newer edit is never silently trashed. 404/410 completes quietly as already deleted.',
    execute: async (ctx): Promise<PendingReplayOutcome> => {
      const capHold = checkStructuralCapability();
      if (capHold) {
        return capHold;
      }
      const fallbackPayload = ctx.record.payload;
      if (!fallbackPayload?.itemId?.trim()) {
        return {
          kind: 'permanent_failed',
          code: 'validation_failed',
          message: 'drive.item.trash requires a valid itemId.',
        };
      }

      const persisted = await durableStore.getPendingChangeById(ctx.record.id);
      const current = persisted
        ? ((persisted.payload as DriveItemTrashPayload | null) ?? fallbackPayload)
        : fallbackPayload;

      const buildTrashEvictedDirective = async (
        active: DriveItemTrashPayload,
        resolvedServerId: string | null,
      ) => {
        const ids = await collectTrashEvictionIds(
          active.itemId,
          ctx.record.entityId,
          resolvedServerId,
        );
        const link = await staging.getLink(active.itemId);
        const affectedParentIds = await resolveKnownParentIds([active.parentId, link?.parentId]);
        return makeEvictedDirective(ids, meta, { affectedParentIds });
      };

      const meta = captureProjectionMeta();
      const itemResolved = await resolveItemServerId(current.itemId);
      if (!itemResolved.ok) {
        // An offline-created item whose create was never sent/discarded needs no server delete.
        return {
          kind: 'succeeded',
          statusCode: 204,
          data: await buildTrashEvictedDirective(current, null),
        };
      }
      const serverId = itemResolved.serverId;

      const persistPayload = async (next: DriveItemTrashPayload) => {
        await durableStore.updatePendingChange(ctx.record.id, { payload: next });
      };

      const makeTrashJobOptions = (active: DriveItemTrashPayload) => {
        const clearJobIdAndRotateKey = async (extra?: Partial<DriveItemTrashPayload>) => {
          const { trashJobId: _done, jobMissingRetries: _retries, ...rest } = active;
          await durableStore.updatePendingChange(ctx.record.id, {
            payload: { ...rest, ...(extra ?? {}) },
            idempotencyKey: newIdempotencyKey(),
          });
        };

        return {
          pendingCode: DRIVE_QUEUE_ERROR_CODES.DELETE_JOB_PENDING,
          pendingMessage: 'Moving this item to Trash…',
          failedFallbackMessage: 'Moving this item to Trash failed on the server.',
          currentMissingRetries: active.jobMissingRetries ?? 0,
          onJobMissingRetry: async (nextRetries: number) => {
            await durableStore.updatePendingChange(ctx.record.id, {
              payload: { ...active, jobMissingRetries: nextRetries },
            });
          },
          onJobMissingReconcile: async (): Promise<PendingReplayOutcome> => {
            const lookup = await fetchRemoteDriveItem(ctx, serverId);
            const abortOutcome = lookupAbortOrAuthOutcome(lookup);
            if (abortOutcome) {
              return abortOutcome;
            }
            if (lookup.kind === 'not_found') {
              return {
                kind: 'succeeded',
                statusCode: 204,
                data: await buildTrashEvictedDirective(active, serverId),
              };
            }
            await clearJobIdAndRotateKey();
            return {
              kind: 'permanent_failed',
              code: DRIVE_QUEUE_ERROR_CODES.DELETE_JOB_FAILED,
              message: 'Moving this item to Trash did not complete on the server.',
            };
          },
          resolveSucceededData: () => buildTrashEvictedDirective(active, serverId),
          onJobFailed: async (lastError: string): Promise<PendingReplayOutcome> => {
            const lookup = await fetchRemoteDriveItem(ctx, serverId);
            const abortOutcome = lookupAbortOrAuthOutcome(lookup);
            if (abortOutcome) {
              return abortOutcome;
            }
            if (lookup.kind === 'not_found') {
              await clearJobIdAndRotateKey();
              return {
                kind: 'succeeded',
                statusCode: 204,
                data: await buildTrashEvictedDirective(active, serverId),
              };
            }
            if (lookup.kind !== 'ok') {
              await clearJobIdAndRotateKey();
              return {
                kind: 'permanent_failed',
                code: DRIVE_QUEUE_ERROR_CODES.DELETE_JOB_FAILED,
                message: lastError,
              };
            }
            const remote = lookup.value;
            const expectedEtag =
              active.kind === 'file'
                ? await resolveChainedWriteEtag(
                    active.itemId,
                    serverId,
                    ctx.record.ifMatch ?? active.expectedWriteEtag,
                    active.forceOverwrite,
                  )
                : null;
            if (expectedEtag && remote.writeEtag && remote.writeEtag !== expectedEtag) {
              await clearJobIdAndRotateKey();
              const attribution = formatDriveAttributionLabel(
                remote.lastModifiedDeviceName,
                remote.lastModifiedSource,
              );
              return stageStructuralConflict(ctx, {
                conflictKind: 'trash_conflict',
                itemId: serverId,
                preserveItemId: true,
                itemKind: active.kind,
                itemName: active.name,
                parentId: remote.parentId ?? active.parentId ?? null,
                localModifiedAt: active.localModifiedAt ?? null,
                localDeviceName: active.localDeviceName ?? null,
                remote,
                statusCode: 412,
                code: DRIVE_QUEUE_ERROR_CODES.TRASH_CONFLICT,
                message: `“${active.name}” was updated on ${attribution} while you deleted it offline.`,
              });
            }
            // Also check live Share Link impact so a concurrent Share Link added while
            // the S3 job was queued promotes to a Share Link hold without string matching.
            try {
              const impactRes = await ctx.sendRequest('/api/v1/drive/trash/impact', {
                method: 'POST',
                includeIdempotencyKey: false,
                includeIfMatch: false,
                jsonBody: { item_ids: [serverId] },
              });
              if (impactRes.ok) {
                const impactJson = asRecord(await impactRes.json().catch(() => null));
                const rawShares = impactJson?.active_share_count;
                if (
                  typeof rawShares === 'number' &&
                  Number.isInteger(rawShares) &&
                  rawShares > (active.confirmedActiveShareCount ?? 0)
                ) {
                  await clearJobIdAndRotateKey({ observedActiveShareCount: rawShares });
                  return {
                    kind: 'waiting_user',
                    code: DRIVE_QUEUE_ERROR_CODES.DELETE_ACTIVE_SHARE_HOLD,
                    message: `This item now has ${rawShares} active Share Link${
                      rawShares === 1 ? '' : 's'
                    }. Moving it to Trash stops ${rawShares === 1 ? 'that link' : 'those links'} from working.`,
                  };
                }
              } else {
                await impactRes.body?.cancel().catch(() => undefined);
              }
            } catch {
              // Fall through to permanent_failed with the job's lastError.
            }
            await clearJobIdAndRotateKey();
            return {
              kind: 'permanent_failed',
              code: DRIVE_QUEUE_ERROR_CODES.DELETE_JOB_FAILED,
              message: lastError,
            };
          },
        };
      };

      if (current.trashJobId) {
        return pollDriveS3Job(ctx, current.trashJobId, makeTrashJobOptions(current));
      }

      // Replay-time transitive descendant safety net for folder Move to Trash:
      // even if intermediate server folders were not cached when Trash was queued,
      // inspect cached Drive ancestry (`driveStore.readParentMap()`, covering both
      // `drive_cached_items` and `drive_search_items`) and walk unknown server
      // ancestors before trashing so an ancestor folder Move to Trash never overtakes
      // a deeper edit.
      if (current.kind === 'folder') {
        const allDriveRows = await durableStore.listPendingChanges({ entityType: 'drive' });
        const earlierRows = allDriveRows.filter(
          (row) => row.id !== ctx.record.id && row.seq < ctx.record.seq,
        );
        if (earlierRows.length > 0) {
          const graph = await buildDriveAncestryGraph(
            allDriveRows,
            staging,
            driveStore,
            cacheStore,
          );
          const missingDeps: string[] = [];
          const fetchedFolders = new Set<string>();

          const checkRowDescendant = async (
            row: PendingChangeRecord,
          ): Promise<
            | { readonly kind: 'outcome'; readonly outcome: PendingReplayOutcome }
            | { readonly kind: 'result'; readonly isDescendant: boolean }
          > => {
            const p = asRecord(row.payload);
            const roots: string[] = [row.entityId];
            if (p) {
              if (row.action === DRIVE_PENDING_ACTIONS.ITEM_MOVE) {
                const src = asTrimmedString(p.sourceParentId);
                const dst = asTrimmedString(p.destinationId);
                if (src) roots.push(src);
                if (dst) roots.push(dst);
              } else {
                const pid = asTrimmedString(p.parentId);
                if (pid) roots.push(pid);
              }
            }

            if (
              roots.some(
                (r) =>
                  graph.isSameOrDescendantOf(r, current.itemId) ||
                  graph.isSameOrDescendantOf(r, serverId),
              )
            ) {
              return { kind: 'result', isDescendant: true };
            }

            // Walk any unresolved server parent chain up to root (at most 32 hops).
            for (const start of roots) {
              let frontier: string | null = start;
              const seen = new Set<string>();
              for (let depth = 0; depth < 32 && frontier; depth += 1) {
                if (seen.has(frontier)) {
                  break;
                }
                seen.add(frontier);
                if (
                  graph.isSameOrDescendantOf(frontier, current.itemId) ||
                  graph.isSameOrDescendantOf(frontier, serverId)
                ) {
                  return { kind: 'result', isDescendant: true };
                }
                if (graph.knownRoots.has(frontier)) {
                  break;
                }
                const knownParents = graph.parentsByItem.get(frontier);
                if (knownParents && knownParents.size > 0) {
                  const nextParent = knownParents.values().next().value ?? null;
                  frontier = nextParent;
                  continue;
                }
                if (isLocalDriveId(frontier) || fetchedFolders.has(frontier)) {
                  break;
                }
                fetchedFolders.add(frontier);
                const lookup = await fetchRemoteDriveItem(ctx, frontier);
                const abortOutcome = lookupAbortOrAuthOutcome(
                  lookup,
                  'drive_descendant_lookup_retry',
                );
                if (abortOutcome) {
                  return { kind: 'outcome', outcome: abortOutcome };
                }
                if (lookup.kind !== 'ok') {
                  break;
                }
                const info = lookup.value;
                graph.linkParent(info.id, info.parentId);
                await staging.upsertLink({
                  localId: info.id,
                  serverId: info.id,
                  kind: info.kind,
                  parentId: info.parentId,
                  name: info.name,
                });
                frontier = info.parentId;
              }
            }
            return { kind: 'result', isDescendant: false };
          };

          for (const row of earlierRows) {
            const check = await checkRowDescendant(row);
            if (check.kind === 'outcome') {
              return check.outcome;
            }
            if (check.isDescendant) {
              missingDeps.push(row.id);
            }
          }

          if (missingDeps.length > 0) {
            const mergedDeps = mergeDependsOnIds(ctx.record.dependsOnIds, missingDeps) ?? [];
            await durableStore.updatePendingChange(ctx.record.id, {
              dependsOnIds: mergedDeps,
            });
            return {
              kind: 'retryable',
              code: 'drive_descendant_dependency_wait',
              message: 'Waiting for pending changes inside this folder to finish.',
              retryAfterMs: 0,
              affectsReachability: false,
            };
          }
        }
      }

      const impactResponse = await ctx.sendRequest('/api/v1/drive/trash/impact', {
        method: 'POST',
        includeIdempotencyKey: false,
        includeIfMatch: false,
        jsonBody: { item_ids: [serverId] },
      });
      if (impactResponse.status === 404) {
        await impactResponse.body?.cancel().catch(() => undefined);
        // Fail closed on 404: an unknown API route returns the same 404 not_found as a
        // missing item. Only self-heal as already deleted after live GET confirms absence.
        const liveCheck = await fetchRemoteDriveItem(ctx, serverId);
        const liveAbort = lookupAbortOrAuthOutcome(liveCheck, 'drive_trash_impact_lookup_retry');
        if (liveAbort) {
          return liveAbort;
        }
        if (liveCheck.kind === 'not_found') {
          return {
            kind: 'succeeded',
            statusCode: 404,
            data: await buildTrashEvictedDirective(current, serverId),
          };
        }
        return {
          kind: 'permanent_failed',
          statusCode: 404,
          code: 'drive_trash_impact_unavailable',
          message: 'Could not verify active Share Links before moving this item to Trash.',
        };
      }
      if (impactResponse.status === 501) {
        await impactResponse.body?.cancel().catch(() => undefined);
        // Explicit Spec #1597 exception to 5xx-stops-pass: 501 parks failed and continues.
        return {
          kind: 'permanent_failed',
          statusCode: 501,
          code: 'http_501',
          message: 'Server does not support Share Link impact checks; kept item out of Trash.',
        };
      }
      const impact = await classifyHttpReplayResponse(impactResponse, { nowMs: ctx.nowMs() });
      if (impact.kind === 'conflict') {
        return {
          kind: 'permanent_failed',
          statusCode: impact.statusCode,
          code: impact.code,
          message: impact.message,
          problem: impact.problem,
        };
      }
      if (impact.kind !== 'succeeded') {
        return impact;
      }
      const impactBody = asRecord(impact.data);
      const rawActiveShareCount = impactBody?.active_share_count;
      if (
        !impactBody ||
        typeof rawActiveShareCount !== 'number' ||
        !Number.isInteger(rawActiveShareCount) ||
        rawActiveShareCount < 0
      ) {
        return {
          kind: 'permanent_failed',
          statusCode: impactResponse.status,
          code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
          message: 'Server returned an invalid Share Link check response; kept item out of Trash.',
        };
      }
      const activeShares = rawActiveShareCount;
      if (activeShares > (current.confirmedActiveShareCount ?? 0)) {
        await persistPayload({
          ...current,
          observedActiveShareCount: activeShares,
        });
        return {
          kind: 'waiting_user',
          code: DRIVE_QUEUE_ERROR_CODES.DELETE_ACTIVE_SHARE_HOLD,
          message: `This item now has ${activeShares} active Share Link${
            activeShares === 1 ? '' : 's'
          }. Moving it to Trash stops ${activeShares === 1 ? 'that link' : 'those links'} from working.`,
        };
      }

      const writeEtag =
        current.kind === 'file'
          ? await resolveChainedWriteEtag(
              current.itemId,
              serverId,
              ctx.record.ifMatch ?? current.expectedWriteEtag,
              current.forceOverwrite,
            )
          : null;

      const trashBody: Record<string, unknown> = {
        item_ids: [serverId],
        ...(isStrongETag(writeEtag)
          ? { expected_write_etag: { [serverId]: writeEtag.trim() } }
          : {}),
      };

      const trashResponse = await ctx.sendRequest('/api/v1/drive/trash', {
        method: 'POST',
        includeIdempotencyKey: true,
        includeIfMatch: false,
        jsonBody: trashBody,
      });
      if (NOT_FOUND_STATUSES.has(trashResponse.status)) {
        await trashResponse.body?.cancel().catch(() => undefined);
        return {
          kind: 'succeeded',
          statusCode: trashResponse.status,
          data: await buildTrashEvictedDirective(current, serverId),
        };
      }
      const trashed = await classifyHttpReplayResponse(trashResponse, { nowMs: ctx.nowMs() });
      if (trashed.kind === 'conflict' && trashed.statusCode === 412) {
        const lookup = await fetchRemoteDriveItem(ctx, serverId);
        const abortOutcome = lookupAbortOrAuthOutcome(lookup);
        if (abortOutcome) {
          return abortOutcome;
        }
        const remote = lookup.kind === 'ok' ? lookup.value : null;
        if (!current.forceOverwrite) {
          const recovered = await tryRecoverPathEtagShift(ctx, {
            localId: current.itemId,
            serverId,
            kind: current.kind,
            baseContentSha256: current.baseContentSha256,
            alreadyRecovered: current.pathEtagRecovered,
            remote,
            markRecovered: async () => {
              await durableStore.updatePendingChange(ctx.record.id, {
                payload: { ...current, pathEtagRecovered: true },
                idempotencyKey: newIdempotencyKey(),
              });
            },
          });
          if (recovered) {
            return recovered;
          }
        }
        const attribution = remote
          ? formatDriveAttributionLabel(remote.lastModifiedDeviceName, remote.lastModifiedSource)
          : null;
        return stageStructuralConflict(ctx, {
          conflictKind: 'trash_conflict',
          itemId: serverId,
          preserveItemId: true,
          itemKind: current.kind,
          itemName: current.name,
          parentId: remote?.parentId ?? current.parentId ?? null,
          localModifiedAt: current.localModifiedAt ?? null,
          localDeviceName: current.localDeviceName ?? null,
          remote,
          fallbackServerWriteEtag: trashed.currentEtag,
          statusCode: 412,
          code: DRIVE_QUEUE_ERROR_CODES.TRASH_CONFLICT,
          message: attribution
            ? `“${current.name}” was updated on ${attribution} while you deleted it offline.`
            : `“${current.name}” was updated on the server while you deleted it offline.`,
        });
      }
      if (trashed.kind !== 'succeeded') {
        return trashed;
      }
      if (trashResponse.status === 202) {
        const jobId = asTrimmedString(asRecord(trashed.data)?.job_id);
        if (!jobId) {
          return {
            kind: 'permanent_failed',
            code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
            message: 'The server accepted the delete but returned no job to follow.',
          };
        }
        const withJob: DriveItemTrashPayload = {
          ...current,
          trashJobId: jobId,
          jobMissingRetries: 0,
        };
        await persistPayload(withJob);
        return pollDriveS3Job(ctx, jobId, makeTrashJobOptions(withJob));
      }
      return {
        ...trashed,
        data: await buildTrashEvictedDirective(current, serverId),
      };
    },
    onSuccessCache: applyDriveReplaySuccessCache,
  };

  const unregisters = [
    registry.register(folderCreateRule as PendingActionReplayRule<unknown>),
    registry.register(fileCreateRule as PendingActionReplayRule<unknown>),
    registry.register(fileEditRule as PendingActionReplayRule<unknown>),
    registry.register(itemRenameRule as PendingActionReplayRule<unknown>),
    registry.register(itemMoveRule as PendingActionReplayRule<unknown>),
    registry.register(trashRule as PendingActionReplayRule<unknown>),
  ];
  return () => {
    for (const off of unregisters) {
      off();
    }
  };
}

// -----------------------------------------------------------------------------
// Share-Link hold & First-Class Conflict Resolvers
// -----------------------------------------------------------------------------

export async function confirmDriveTrashRevokesShares(
  engine: PendingChangesEngine,
  pendingChangeId: string,
): Promise<PendingChangeRecord | null> {
  const snapshot = await engine.refreshSnapshot();
  const item = snapshot.items.find((row) => row.id === pendingChangeId);
  if (!item || item.action !== DRIVE_PENDING_ACTIONS.ITEM_TRASH) {
    return null;
  }
  const payload = (item.payload ?? {}) as DriveItemTrashPayload;
  // Never invent a share count when observedActiveShareCount is missing: 0 causes
  // the rule to re-check /api/v1/drive/trash/impact cleanly instead of assuming 1.
  const confirmed = Math.max(
    payload.confirmedActiveShareCount ?? 0,
    payload.observedActiveShareCount ?? 0,
  );
  return engine.retryItem(item.id, {
    payload: {
      ...payload,
      confirmedActiveShareCount: confirmed,
    },
  });
}

export function isHeldDriveTrashShareItem(record: PendingChangeRecord): boolean {
  return (
    record.status === 'waiting_user' &&
    record.action === DRIVE_PENDING_ACTIONS.ITEM_TRASH &&
    record.lastErrorCode === DRIVE_QUEUE_ERROR_CODES.DELETE_ACTIVE_SHARE_HOLD
  );
}

export function isDriveConflictRecord(record: PendingChangeRecord): boolean {
  if (record.status !== 'conflict' || record.entityType !== 'drive') {
    return false;
  }
  return Object.values(DRIVE_PENDING_ACTIONS).includes(record.action as DrivePendingAction);
}

/**
 * Returns `false` for conflict shapes where resending the original mutation cannot
 * succeed (e.g. rename/move `409 name_collision` or `404 edit_vs_remote_delete`),
 * so `SyncIssuesSheet` hides **Keep mine** instead of offering a broken button.
 */
export function driveConflictSupportsKeepMine(
  record: PendingChangeRecord,
  conflict: DriveConflictSnapshot | null | undefined,
): boolean {
  const kind = conflict?.conflictKind ?? null;
  if (
    record.action === DRIVE_PENDING_ACTIONS.ITEM_RENAME ||
    record.action === DRIVE_PENDING_ACTIONS.ITEM_MOVE
  ) {
    if (
      kind === 'name_collision' ||
      kind === 'edit_vs_remote_delete' ||
      record.lastErrorCode === DRIVE_QUEUE_ERROR_CODES.NAME_COLLISION ||
      record.lastErrorCode === DRIVE_QUEUE_ERROR_CODES.EDIT_VS_REMOTE_DELETE
    ) {
      return false;
    }
  }
  if (record.action === DRIVE_PENDING_ACTIONS.FOLDER_CREATE && conflict?.itemKind === 'file') {
    // Cannot reuse/merge a folder onto an existing server file.
    return false;
  }
  return true;
}

/**
 * Collects all queued Drive rows that causally depend on `rootPendingChangeId`
 * (transitively via `dependsOnIds` or via sharing an offline-created `local_drv_…` ID).
 */
export function listDependentDrivePendingChanges(
  allItems: readonly PendingChangeRecord[],
  rootPendingChangeId: string,
): PendingChangeRecord[] {
  const root = allItems.find((row) => row.id === rootPendingChangeId);
  if (!root) {
    return [];
  }
  const visitedIds = new Set<string>([rootPendingChangeId]);
  const ownedLocalIds = new Set<string>();
  if (
    (root.action === DRIVE_PENDING_ACTIONS.FILE_CREATE ||
      root.action === DRIVE_PENDING_ACTIONS.FOLDER_CREATE) &&
    isLocalDriveId(root.entityId)
  ) {
    ownedLocalIds.add(root.entityId);
  }

  const dependents: PendingChangeRecord[] = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of allItems) {
      if (row.entityType !== 'drive' || visitedIds.has(row.id)) {
        continue;
      }
      const p = asRecord(row.payload);
      const dependsOnVisited = row.dependsOnIds.some((dep) => visitedIds.has(dep));
      const targetsOwnedLocal =
        ownedLocalIds.has(row.entityId) ||
        (typeof p?.parentId === 'string' && ownedLocalIds.has(p.parentId)) ||
        (typeof p?.destinationId === 'string' && ownedLocalIds.has(p.destinationId));
      if (dependsOnVisited || targetsOwnedLocal) {
        visitedIds.add(row.id);
        dependents.push(row);
        if (
          (row.action === DRIVE_PENDING_ACTIONS.FILE_CREATE ||
            row.action === DRIVE_PENDING_ACTIONS.FOLDER_CREATE) &&
          isLocalDriveId(row.entityId)
        ) {
          ownedLocalIds.add(row.entityId);
        }
        changed = true;
      }
    }
  }
  return dependents;
}

async function cleanupStagedFilesForDiscardedRecords(
  records: readonly PendingChangeRecord[],
  remainingItems: readonly PendingChangeRecord[],
  remainingConflicts: readonly DriveConflictSnapshot[],
  options?: {
    readonly filesystem?: StorageFilesystem;
    readonly binaryFiles?: BinaryFileStore;
    readonly pendingUploadsDir?: string;
  },
): Promise<void> {
  if (!options?.pendingUploadsDir) {
    return;
  }
  const referenced = new Set<string>();
  for (const row of remainingItems) {
    const p = asRecord(row.payload);
    const rel = asTrimmedString(p?.localRelPath);
    if (rel) {
      referenced.add(rel);
    }
  }
  for (const c of remainingConflicts) {
    if (c.localRelPath) referenced.add(c.localRelPath);
    if (c.serverRelPath) referenced.add(c.serverRelPath);
  }
  for (const row of records) {
    const p = asRecord(row.payload);
    const rel = asTrimmedString(p?.localRelPath);
    if (!rel || referenced.has(rel)) {
      continue;
    }
    const fullPath =
      rel.startsWith('/') || rel.startsWith('file://')
        ? rel
        : joinStoragePath(options.pendingUploadsDir, rel);
    if (options.filesystem) {
      await options.filesystem.remove(fullPath).catch(() => undefined);
    } else if (options.binaryFiles) {
      await options.binaryFiles.deleteFile(fullPath).catch(() => undefined);
    }
  }
}

/**
 * Discards a Drive pending change together with any causally dependent follow-ups
 * (e.g. discarding a failed folder create also discards queued child uploads/subfolders),
 * cleaning up conflicts, local links, and unreferenced staged files.
 */
export async function discardDrivePendingChangeWithDependents(
  engine: PendingChangesEngine,
  driveStagingStore: DurableDriveStagingStore,
  pendingChangeId: string,
  options?: {
    readonly filesystem?: StorageFilesystem;
    readonly binaryFiles?: BinaryFileStore;
    readonly pendingUploadsDir?: string;
  },
): Promise<readonly PendingChangeRecord[]> {
  const snapshot = await engine.refreshSnapshot();
  const root = snapshot.items.find((row) => row.id === pendingChangeId);
  if (!root) {
    return [];
  }
  const dependents = listDependentDrivePendingChanges(snapshot.items, pendingChangeId);
  const toDiscard = [...dependents.reverse(), root];

  for (const row of toDiscard) {
    const conflict = await driveStagingStore.getConflictByPendingChangeId(row.id);
    await driveStagingStore.deleteConflictByPendingChangeId(row.id);
    if (
      (row.action === DRIVE_PENDING_ACTIONS.FILE_CREATE ||
        row.action === DRIVE_PENDING_ACTIONS.FOLDER_CREATE) &&
      isLocalDriveId(row.entityId)
    ) {
      await driveStagingStore.deleteLink(row.entityId);
    }
    await engine.discardItem(row.id);
    if (conflict && options?.filesystem && options.pendingUploadsDir) {
      const conflictDir = joinStoragePath(
        options.pendingUploadsDir,
        'drive-conflicts',
        conflict.conflictId,
      );
      await options.filesystem.remove(conflictDir).catch(() => undefined);
    }
  }

  const afterSnapshot = await engine.refreshSnapshot();
  const remainingConflicts = await driveStagingStore.listConflicts();
  await cleanupStagedFilesForDiscardedRecords(
    toDiscard,
    afterSnapshot.items,
    remainingConflicts,
    options,
  );
  return toDiscard;
}

/**
 * Resolves a staged Drive conflict with **Keep mine**:
 * updates the pending mutation to overwrite / proceed using the latest
 * `serverWriteEtag` (or recreate if deleted on the server), rotates `Idempotency-Key`
 * so the changed preconditions/body never hit `422`, and clears the conflict snapshot
 * so the queue replays immediately.
 */
export async function resolveDriveConflictKeepMine(
  engine: PendingChangesEngine,
  driveStagingStore: DurableDriveStagingStore,
  pendingChangeId: string,
): Promise<PendingChangeRecord | null> {
  const snapshot = await engine.refreshSnapshot();
  const record = snapshot.items.find((row) => row.id === pendingChangeId);
  if (!record) {
    return null;
  }
  const conflict = await driveStagingStore.getConflictByPendingChangeId(pendingChangeId);
  if (!driveConflictSupportsKeepMine(record, conflict)) {
    return null;
  }
  const serverEtag = conflict?.serverWriteEtag ?? null;

  let nextPayload: unknown = record.payload;
  let nextIfMatch: string | null = serverEtag;

  switch (record.action) {
    case DRIVE_PENDING_ACTIONS.FILE_EDIT: {
      const payload = (record.payload ?? {}) as DriveFileEditPayload;
      const recreate = conflict?.conflictKind === 'edit_vs_remote_delete';
      nextPayload = {
        ...payload,
        forceOverwrite: true,
        ...(recreate ? { recreateIfDeleted: true } : {}),
        tusUploadUrl: null,
      };
      nextIfMatch = recreate ? null : serverEtag;
      break;
    }
    case DRIVE_PENDING_ACTIONS.FILE_CREATE: {
      const payload = (record.payload ?? {}) as DriveFileCreatePayload;
      nextPayload = {
        ...payload,
        collisionPolicy: 'replace',
        forceOverwrite: true,
        tusUploadUrl: null,
      };
      nextIfMatch = serverEtag;
      break;
    }
    case DRIVE_PENDING_ACTIONS.FOLDER_CREATE: {
      const payload = (record.payload ?? {}) as DriveFolderCreatePayload;
      nextPayload = {
        ...payload,
        reuseExisting: true,
      };
      nextIfMatch = null;
      break;
    }
    case DRIVE_PENDING_ACTIONS.ITEM_RENAME: {
      const payload = (record.payload ?? {}) as DriveItemRenamePayload;
      nextPayload = {
        ...payload,
        expectedWriteEtag: serverEtag,
        forceOverwrite: true,
      };
      nextIfMatch = serverEtag;
      break;
    }
    case DRIVE_PENDING_ACTIONS.ITEM_MOVE: {
      const payload = (record.payload ?? {}) as DriveItemMovePayload;
      nextPayload = {
        ...payload,
        expectedWriteEtag: serverEtag,
        forceOverwrite: true,
      };
      nextIfMatch = serverEtag;
      break;
    }
    case DRIVE_PENDING_ACTIONS.ITEM_TRASH: {
      const payload = (record.payload ?? {}) as DriveItemTrashPayload;
      nextPayload = {
        ...payload,
        expectedWriteEtag: serverEtag,
        forceOverwrite: true,
      };
      nextIfMatch = serverEtag;
      break;
    }
  }

  const updated = await engine.retryItem(pendingChangeId, {
    idempotencyKey: newIdempotencyKey(),
    ifMatch: nextIfMatch,
    payload: nextPayload,
  });
  await driveStagingStore.deleteConflictByPendingChangeId(pendingChangeId);
  return updated;
}

export interface ResolveDriveConflictKeepServerResult {
  readonly itemId: string;
  readonly serverWriteEtag: string | null;
  readonly serverContentText: string | null;
  readonly serverRelPath: string | null;
}

function listFollowingQueuedFileEdits(
  allItems: readonly PendingChangeRecord[],
  root: PendingChangeRecord,
  conflictItemId: string | null,
): PendingChangeRecord[] {
  const ordered = allItems
    .filter(
      (row) =>
        row.id !== root.id &&
        row.seq > root.seq &&
        row.entityType === 'drive' &&
        (row.itemKey === root.itemKey ||
          row.entityId === root.entityId ||
          (conflictItemId !== null && row.entityId === conflictItemId)),
    )
    .sort((a, b) => a.seq - b.seq);

  const edits: PendingChangeRecord[] = [];
  for (const row of ordered) {
    if (row.action === DRIVE_PENDING_ACTIONS.FILE_EDIT && row.status === 'pending') {
      edits.push(row);
    } else {
      break;
    }
  }
  return edits;
}

function listFollowingQueuedSameItemOps(
  allItems: readonly PendingChangeRecord[],
  root: PendingChangeRecord,
  conflictItemId: string | null,
): PendingChangeRecord[] {
  return allItems
    .filter(
      (row) =>
        row.id !== root.id &&
        row.seq > root.seq &&
        row.entityType === 'drive' &&
        (row.itemKey === root.itemKey ||
          row.entityId === root.entityId ||
          (conflictItemId !== null && row.entityId === conflictItemId)),
    )
    .sort((a, b) => a.seq - b.seq);
}

async function cleanupConflictArtifacts(
  conflict: DriveConflictSnapshot | null | undefined,
  options?: {
    readonly filesystem?: StorageFilesystem;
    readonly binaryFiles?: BinaryFileStore;
    readonly pendingUploadsDir?: string;
  },
  preserveLocalRelPath?: string | null,
): Promise<void> {
  if (!conflict || !options?.pendingUploadsDir) {
    return;
  }
  const conflictPrefix = `drive-conflicts/${conflict.conflictId}/`;
  const normalizedPreserve = preserveLocalRelPath?.trim() ?? '';
  const preservesFileInConflictDir =
    normalizedPreserve.length > 0 &&
    (normalizedPreserve.startsWith(conflictPrefix) || normalizedPreserve === conflict.localRelPath);

  if (preservesFileInConflictDir) {
    // Keep the conflict directory and staged local file alive until the queued upload
    // commits (so transient 503 retries or offline resolutions never lose the user's
    // imported Files-app copy); only remove the read-only server comparison copy here.
    const serverRel = conflict.serverRelPath?.trim();
    if (serverRel && serverRel !== normalizedPreserve) {
      const fullServerPath =
        serverRel.startsWith('/') || serverRel.startsWith('file://')
          ? serverRel
          : joinStoragePath(options.pendingUploadsDir, serverRel);
      if (options.filesystem) {
        await options.filesystem.remove(fullServerPath).catch(() => undefined);
      } else if (options.binaryFiles) {
        await options.binaryFiles.deleteFile(fullServerPath).catch(() => undefined);
      }
    }
    return;
  }

  if (options.filesystem) {
    const conflictDir = joinStoragePath(
      options.pendingUploadsDir,
      'drive-conflicts',
      conflict.conflictId,
    );
    await options.filesystem.remove(conflictDir).catch(() => undefined);
  }
}

async function remapRemainingFollowUpsToConflictCopy(
  durableStore: DurableStore,
  remainingOps: readonly PendingChangeRecord[],
  conflictCopyLocalId: string,
  conflictCopyPendingId: string,
): Promise<void> {
  for (const row of remainingOps) {
    const raw = asRecord(row.payload);
    if (!raw) {
      continue;
    }
    let nextPayload: Record<string, unknown> = { ...raw, itemId: conflictCopyLocalId };
    if (row.action === DRIVE_PENDING_ACTIONS.FILE_EDIT) {
      const { baseWriteEtag: _staleEtag, baseContentSha256: _staleSha, ...rest } = nextPayload;
      nextPayload = { ...rest, itemId: conflictCopyLocalId };
    } else if (
      row.action === DRIVE_PENDING_ACTIONS.ITEM_RENAME ||
      row.action === DRIVE_PENDING_ACTIONS.ITEM_MOVE ||
      row.action === DRIVE_PENDING_ACTIONS.ITEM_TRASH
    ) {
      const { expectedWriteEtag: _staleEtag, baseContentSha256: _staleSha, ...rest } = nextPayload;
      nextPayload = { ...rest, itemId: conflictCopyLocalId };
    }
    await durableStore.updatePendingChange(row.id, {
      payload: nextPayload,
      ifMatch: null,
      dependsOnIds: mergeDependsOnIds(row.dependsOnIds, [conflictCopyPendingId]) ?? [
        conflictCopyPendingId,
      ],
    });
  }
}

async function syncServerFileLinkFromConflict(
  driveStagingStore: DurableDriveStagingStore,
  conflict: DriveConflictSnapshot,
): Promise<void> {
  if (!conflict.serverWriteEtag || conflict.itemKind !== 'file') {
    return;
  }
  const existingByServer = await driveStagingStore.getLinkByServerId(conflict.itemId);
  const targetLocalId = existingByServer?.localId ?? conflict.itemId;
  await driveStagingStore.upsertLink({
    localId: targetLocalId,
    serverId: conflict.itemId,
    kind: 'file',
    parentId: conflict.parentId,
    name: conflict.itemName,
    writeEtag: conflict.serverWriteEtag,
    contentSha256: conflict.serverContentSha256,
    etagTrusted: true,
  });
  const siblings = await driveStagingStore.listLinksByServerId(conflict.itemId);
  for (const sibling of siblings) {
    if (sibling.localId === targetLocalId) {
      continue;
    }
    await driveStagingStore.upsertLink({
      localId: sibling.localId,
      serverId: conflict.itemId,
      kind: 'file',
      parentId: conflict.parentId,
      name: conflict.itemName,
      writeEtag: conflict.serverWriteEtag,
      contentSha256: conflict.serverContentSha256,
      etagTrusted: true,
    });
  }
}

async function resolveSourceWriteEtagForKeepBoth(
  driveStagingStore: DurableDriveStagingStore,
  itemId: string,
  payloadExpectedWriteEtag: string | null | undefined,
  recordIfMatch: string | null | undefined,
): Promise<string | null> {
  const link =
    (await driveStagingStore.getLink(itemId)) ??
    (await driveStagingStore.getLinkByServerId(itemId));
  if (link?.etagTrusted && isStrongETag(link.writeEtag)) {
    return link.writeEtag.trim();
  }
  if (isStrongETag(payloadExpectedWriteEtag)) {
    return payloadExpectedWriteEtag.trim();
  }
  if (isStrongETag(recordIfMatch)) {
    return recordIfMatch.trim();
  }
  if (isStrongETag(link?.writeEtag)) {
    return link.writeEtag.trim();
  }
  return null;
}

/**
 * Resolves a staged Drive conflict with **Keep the server's**:
 * - On an offline `FOLDER_CREATE` colliding with a server folder, links the local
 *   folder ID to the server folder so queued child uploads/subfolders still replay
 *   into the server's folder.
 * - On an offline `FILE_CREATE` (or folder colliding with a file), discards queued
 *   follow-ups targeting the discarded local item so they can never act on the
 *   server's unrelated file.
 * - On `FILE_EDIT`, discards follow-up queued `FILE_EDIT`s waiting behind the
 *   conflicted file (and all queued follow-ups on `edit_vs_remote_delete`) BEFORE
 *   discarding the conflicted edit so a post-conflict local save can never race
 *   onto the server's authoritative version (matching Rust).
 * - On `ITEM_RENAME` / `ITEM_MOVE` `name_collision`, cancels the local rename/move
 *   without overwriting the source item's cached `write_etag` with the colliding
 *   target's `serverWriteEtag`.
 */
export async function resolveDriveConflictKeepServer(
  engine: PendingChangesEngine,
  driveStagingStore: DurableDriveStagingStore,
  pendingChangeId: string,
  options?: {
    readonly binaryFiles?: BinaryFileStore;
    readonly filesystem?: StorageFilesystem;
    readonly pendingUploadsDir?: string;
  },
): Promise<ResolveDriveConflictKeepServerResult | null> {
  const snapshot = await engine.refreshSnapshot();
  const record = snapshot.items.find((row) => row.id === pendingChangeId) ?? null;
  const conflict = await driveStagingStore.getConflictByPendingChangeId(pendingChangeId);

  const discardedRecords: PendingChangeRecord[] = record ? [record] : [];

  if (
    record?.action === DRIVE_PENDING_ACTIONS.FOLDER_CREATE &&
    conflict?.itemKind === 'folder' &&
    conflict.itemId &&
    conflict.itemId !== record.entityId
  ) {
    // Keep the server's folder: link localFolderId -> server folder ID so queued
    // children inside this folder replay cleanly into the server's folder.
    await driveStagingStore.upsertLink({
      localId: record.entityId,
      serverId: conflict.itemId,
      kind: 'folder',
      parentId: conflict.parentId,
      name: conflict.itemName,
      etagTrusted: false,
    });
  } else if (
    record &&
    (record.action === DRIVE_PENDING_ACTIONS.FILE_CREATE ||
      record.action === DRIVE_PENDING_ACTIONS.FOLDER_CREATE) &&
    isLocalDriveId(record.entityId)
  ) {
    // Discard queued follow-ups targeting this local create so they never act on
    // the unrelated server item.
    const dependents = listDependentDrivePendingChanges(snapshot.items, pendingChangeId);
    for (const dep of dependents.reverse()) {
      await driveStagingStore.deleteConflictByPendingChangeId(dep.id);
      await engine.discardItem(dep.id);
      discardedRecords.push(dep);
    }
    await driveStagingStore.deleteLink(record.entityId);
  } else if (
    record &&
    (record.action === DRIVE_PENDING_ACTIONS.ITEM_RENAME ||
      record.action === DRIVE_PENDING_ACTIONS.ITEM_MOVE) &&
    conflict?.conflictKind === 'name_collision'
  ) {
    // Cancel the local rename/move without overwriting the source item's link
    // with the colliding target item's `serverWriteEtag`.
  } else if (record) {
    if (conflict?.conflictKind === 'edit_vs_remote_delete') {
      // User accepted the remote deletion: discard all follow-up queued ops on this item first.
      const followingOps = listFollowingQueuedSameItemOps(
        snapshot.items,
        record,
        conflict.itemId ?? null,
      );
      for (const dep of followingOps.reverse()) {
        await driveStagingStore.deleteConflictByPendingChangeId(dep.id);
        await engine.discardItem(dep.id);
        discardedRecords.push(dep);
      }
      await driveStagingStore.deleteLink(record.entityId);
    } else {
      // Discard ALL following queued content edits waiting behind the conflicted item FIRST
      // (whether the conflicted op was FILE_EDIT, ITEM_RENAME, ITEM_MOVE, or ITEM_TRASH,
      // while `pendingChangeId` is still `conflict` blocking the itemKey) so a post-conflict
      // save can never overwrite the server version the user chose to keep (matching Rust).
      const followUpEdits = listFollowingQueuedFileEdits(
        snapshot.items,
        record,
        conflict?.itemId ?? null,
      );
      for (const edit of followUpEdits.reverse()) {
        await driveStagingStore.deleteConflictByPendingChangeId(edit.id);
        await engine.discardItem(edit.id);
        discardedRecords.push(edit);
      }
      if (conflict?.serverWriteEtag && conflict.itemKind === 'file') {
        await syncServerFileLinkFromConflict(driveStagingStore, conflict);
      }
    }
  } else if (conflict?.serverWriteEtag && conflict.itemKind === 'file') {
    await syncServerFileLinkFromConflict(driveStagingStore, conflict);
  }

  await driveStagingStore.deleteConflictByPendingChangeId(pendingChangeId);
  await engine.discardItem(pendingChangeId);

  await cleanupConflictArtifacts(conflict, options);

  const afterSnapshot = await engine.refreshSnapshot();
  const remainingConflicts = await driveStagingStore.listConflicts();
  await cleanupStagedFilesForDiscardedRecords(
    discardedRecords,
    afterSnapshot.items,
    remainingConflicts,
    options,
  );

  if (!conflict) {
    return null;
  }
  return {
    itemId: conflict.itemId,
    serverWriteEtag: conflict.serverWriteEtag,
    serverContentText: conflict.serverContentText,
    serverRelPath: conflict.serverRelPath,
  };
}

export interface ResolveDriveConflictKeepBothOptions {
  readonly durableStore: DurableStore;
  readonly localDeviceName?: string | null;
  readonly nowIso?: string;
  readonly binaryFiles?: BinaryFileStore;
  readonly filesystem?: StorageFilesystem;
  readonly pendingUploadsDir?: string;
  readonly driveStore?: DriveReadThroughStore;
}

export interface ResolveDriveConflictKeepBothResult {
  readonly conflictCopyName: string;
  readonly replacementRecord: PendingChangeRecord;
}

/**
 * Resolves a staged Drive conflict with **Keep both** (ADR-0039):
 * leaves the server's version untouched at the original path and saves the User's
 * local version as `<name> (Conflict from <device> <YYYY-MM-DD>).<ext>` (stepping
 * cleanly through `(2)`–`(100)` with rotated `Idempotency-Key`s on `409 already_exists`).
 * - For `FILE_CREATE` / `FOLDER_CREATE`, updates the existing create row in-place
 *   with a rotated `Idempotency-Key` so the original `local_drv_…` ID and any queued
 *   follow-up mutations unblock and stay bound to the user's new copy.
 * - For `FILE_EDIT`, folds any follow-up queued `FILE_EDIT`s waiting behind the
 *   conflicted item into the conflict copy, enqueues the conflict copy durably
 *   BEFORE discarding the conflicted edit + follow-ups, and syncs the original
 *   item's cached `write_etag` to the server's version.
 * - For `ITEM_RENAME` and `ITEM_MOVE`, renames to the conflict copy name using the
 *   source item's ETag (never the colliding target's `serverWriteEtag` on
 *   `name_collision`) and chains the updated `write_etag` into the move transfer.
 */
export async function resolveDriveConflictKeepBoth(
  engine: PendingChangesEngine,
  driveStagingStore: DurableDriveStagingStore,
  pendingChangeId: string,
  options: ResolveDriveConflictKeepBothOptions,
): Promise<ResolveDriveConflictKeepBothResult | null> {
  const snapshot = await engine.refreshSnapshot();
  const record = snapshot.items.find((row) => row.id === pendingChangeId);
  if (!record) {
    return null;
  }
  const conflict = await driveStagingStore.getConflictByPendingChangeId(pendingChangeId);
  const deviceLabel = options.localDeviceName ?? conflict?.localDeviceName ?? 'This device';
  const dateIso = options.nowIso ?? conflict?.localModifiedAt ?? new Date().toISOString();

  if (record.action === DRIVE_PENDING_ACTIONS.FILE_CREATE) {
    const payload = record.payload as DriveFileCreatePayload;
    const baseName = payload.conflictCopy?.baseName ?? conflict?.itemName ?? payload.name;
    const conflictCopyName = formatDriveConflictCopyName(baseName, deviceLabel, dateIso, 0);
    const parentId = conflict ? conflict.parentId : (payload.parentId ?? null);

    // Fold any follow-up queued FILE_EDITs targeting this local file into the conflict copy.
    const followUpEdits = listFollowingQueuedFileEdits(snapshot.items, record, null);
    const newestEdit =
      followUpEdits.length > 0
        ? (followUpEdits[followUpEdits.length - 1]!.payload as DriveFileEditPayload)
        : null;

    const nextLocalRelPath = newestEdit ? (newestEdit.localRelPath ?? null) : payload.localRelPath;
    const nextInlineText = newestEdit
      ? (newestEdit.inlineTextContent ?? null)
      : payload.inlineTextContent;
    const nextByteSize = newestEdit ? newestEdit.byteSize : payload.byteSize;
    const nextSha256 = newestEdit ? newestEdit.contentSha256 : payload.contentSha256;
    const nextMimeType = newestEdit?.mimeType ?? payload.mimeType;
    const nextKey = newIdempotencyKey();

    const foldedPayload: DriveFileCreatePayload = {
      ...payload,
      name: conflictCopyName,
      parentId,
      ...(nextMimeType !== undefined ? { mimeType: nextMimeType } : {}),
      byteSize: nextByteSize,
      contentSha256: nextSha256,
      localRelPath: nextLocalRelPath,
      inlineTextContent: nextInlineText,
      collisionPolicy: 'create_only',
      tusUploadUrl: null,
      conflictCopy: {
        baseName,
        deviceName: deviceLabel,
        dateIso,
        attempt: 0,
      },
    };

    // Crash-safe ordering: persist the folded payload into durable.db FIRST while the row
    // is still `conflict` (so no follow-up can race AND no bytes are lost if we crash),
    // THEN discard the superseded follow-up edits, THEN flip the row back to `pending`.
    await options.durableStore.updatePendingChange(pendingChangeId, {
      idempotencyKey: nextKey,
      ifMatch: null,
      payload: foldedPayload,
    });
    await driveStagingStore.upsertLink({
      localId: payload.localItemId,
      serverId: null,
      kind: 'file',
      parentId,
      name: conflictCopyName,
      contentSha256: nextSha256,
      etagTrusted: false,
    });

    const discardedRecords: PendingChangeRecord[] = newestEdit ? [record] : [];
    for (const edit of followUpEdits.reverse()) {
      await driveStagingStore.deleteConflictByPendingChangeId(edit.id);
      await engine.discardItem(edit.id);
      discardedRecords.push(edit);
    }

    const updated = await engine.retryItem(pendingChangeId, {
      idempotencyKey: nextKey,
      ifMatch: null,
      payload: foldedPayload,
    });
    await driveStagingStore.deleteConflictByPendingChangeId(pendingChangeId);
    await cleanupConflictArtifacts(conflict, options, nextLocalRelPath);
    if (discardedRecords.length > 0) {
      const afterSnapshot = await engine.refreshSnapshot();
      const remainingConflicts = await driveStagingStore.listConflicts();
      await cleanupStagedFilesForDiscardedRecords(
        discardedRecords,
        afterSnapshot.items,
        remainingConflicts,
        options,
      );
    }
    if (!updated) {
      return null;
    }
    return {
      conflictCopyName,
      replacementRecord: updated,
    };
  }

  if (record.action === DRIVE_PENDING_ACTIONS.FILE_EDIT) {
    const payload = record.payload as DriveFileEditPayload;
    const baseName = conflict?.itemName ?? payload.name;
    const conflictCopyName = formatDriveConflictCopyName(baseName, deviceLabel, dateIso, 0);
    const parentId = conflict ? conflict.parentId : (payload.parentId ?? null);

    // Fold any follow-up queued FILE_EDITs waiting behind this conflicted item so the
    // newest bytes upload once to the conflict copy and never overwrite the server file.
    const followUpEdits = listFollowingQueuedFileEdits(
      snapshot.items,
      record,
      conflict?.itemId ?? null,
    );
    const newestEdit =
      followUpEdits.length > 0
        ? (followUpEdits[followUpEdits.length - 1]!.payload as DriveFileEditPayload)
        : null;

    const chosenRelPath = newestEdit
      ? (newestEdit.localRelPath ?? null)
      : (conflict?.localRelPath ?? payload.localRelPath ?? null);
    const chosenInlineText = newestEdit
      ? typeof newestEdit.inlineTextContent === 'string' && !chosenRelPath
        ? newestEdit.inlineTextContent
        : undefined
      : typeof payload.inlineTextContent === 'string' && !chosenRelPath
        ? payload.inlineTextContent
        : conflict?.localContentText !== null &&
            conflict?.localContentText !== undefined &&
            !chosenRelPath
          ? conflict.localContentText
          : undefined;
    const chosenByteSize = newestEdit
      ? newestEdit.byteSize
      : (conflict?.localByteSize ?? payload.byteSize);
    const chosenSha256 = newestEdit
      ? newestEdit.contentSha256
      : (conflict?.localContentSha256 ?? payload.contentSha256);
    const chosenMimeType = newestEdit?.mimeType ?? conflict?.mimeType ?? payload.mimeType ?? null;

    const created = await enqueueDriveFileCreate(
      engine,
      options.durableStore,
      {
        name: conflictCopyName,
        parentId,
        mimeType: chosenMimeType,
        localRelPath: chosenRelPath,
        ...(chosenInlineText !== undefined ? { textContent: chosenInlineText } : {}),
        byteSize: chosenByteSize,
        contentSha256: chosenSha256,
        localDeviceName: deviceLabel,
        localModifiedAt: dateIso,
        collisionPolicy: 'create_only',
        conflictCopy: {
          baseName,
          deviceName: deviceLabel,
          dateIso,
          attempt: 0,
        },
        binaryFiles: options.binaryFiles,
        filesystem: options.filesystem,
        pendingUploadsDir: options.pendingUploadsDir,
        driveStore: options.driveStore,
      },
      driveStagingStore,
    );

    // Sync original item's link to the authoritative server version when it still exists;
    // when the server item was deleted remotely, remap any remaining follow-up queued ops
    // (e.g. rename/move/trash) onto the new conflict copy so they unblock cleanly!
    if (conflict && conflict.conflictKind !== 'edit_vs_remote_delete') {
      await syncServerFileLinkFromConflict(driveStagingStore, conflict);
    } else if (conflict?.conflictKind === 'edit_vs_remote_delete') {
      const foldedIds = new Set(followUpEdits.map((e) => e.id));
      const remainingSameItemOps = listFollowingQueuedSameItemOps(
        snapshot.items,
        record,
        conflict.itemId ?? null,
      ).filter((row) => !foldedIds.has(row.id));
      await remapRemainingFollowUpsToConflictCopy(
        options.durableStore,
        remainingSameItemOps,
        created.localItemId,
        created.record.id,
      );
    }

    // Discard follow-up queued edits FIRST (while pendingChangeId is still blocking itemKey),
    // then clear the conflict and discard pendingChangeId LAST.
    const discardedRecords: PendingChangeRecord[] = [record];
    for (const edit of followUpEdits.reverse()) {
      await driveStagingStore.deleteConflictByPendingChangeId(edit.id);
      await engine.discardItem(edit.id);
      discardedRecords.push(edit);
    }

    await driveStagingStore.deleteConflictByPendingChangeId(pendingChangeId);
    await engine.discardItem(pendingChangeId);
    await cleanupConflictArtifacts(conflict, options, chosenRelPath);
    const afterSnapshot = await engine.refreshSnapshot();
    const remainingConflicts = await driveStagingStore.listConflicts();
    await cleanupStagedFilesForDiscardedRecords(
      discardedRecords,
      afterSnapshot.items,
      remainingConflicts,
      options,
    );
    return {
      conflictCopyName,
      replacementRecord: created.record,
    };
  }

  if (record.action === DRIVE_PENDING_ACTIONS.FOLDER_CREATE) {
    const payload = record.payload as DriveFolderCreatePayload;
    const baseName = payload.conflictCopy?.baseName ?? conflict?.itemName ?? payload.name;
    const conflictCopyName = formatDriveConflictCopyName(baseName, deviceLabel, dateIso, 0);
    const nextKey = newIdempotencyKey();
    await driveStagingStore.upsertLink({
      localId: payload.localFolderId,
      serverId: null,
      kind: 'folder',
      parentId: payload.parentId ?? null,
      name: conflictCopyName,
      createDispatched: false,
      createIdempotencyKey: nextKey,
    });
    const updated = await engine.retryItem(pendingChangeId, {
      idempotencyKey: nextKey,
      payload: {
        ...payload,
        name: conflictCopyName,
        conflictCopyRename: true,
        conflictCopy: {
          baseName,
          deviceName: deviceLabel,
          dateIso,
          attempt: 0,
        },
      } satisfies DriveFolderCreatePayload,
    });
    await driveStagingStore.deleteConflictByPendingChangeId(pendingChangeId);
    await cleanupConflictArtifacts(conflict, options);
    if (!updated) {
      return null;
    }
    return {
      conflictCopyName,
      replacementRecord: updated,
    };
  }

  if (record.action === DRIVE_PENDING_ACTIONS.ITEM_RENAME) {
    const payload = record.payload as DriveItemRenamePayload;
    const baseName = payload.conflictCopy?.baseName ?? payload.name;
    const conflictCopyName = formatDriveConflictCopyName(baseName, deviceLabel, dateIso, 0);
    const isNameCollision = conflict?.conflictKind === 'name_collision';

    // On a content version_conflict / edit_vs_remote_delete with follow-up queued FILE_EDITs,
    // upload the newest local edit as a separate conflict copy and leave the server's file
    // completely untouched (matching Rust resolve_keep_both Case C).
    if (!isNameCollision) {
      const followUpEdits = listFollowingQueuedFileEdits(
        snapshot.items,
        record,
        conflict?.itemId ?? null,
      );
      if (followUpEdits.length > 0) {
        const newestEdit = followUpEdits[followUpEdits.length - 1]!.payload as DriveFileEditPayload;
        const parentId = conflict?.parentId ?? payload.parentId ?? newestEdit.parentId ?? null;
        const chosenRelPath = newestEdit.localRelPath ?? null;
        const chosenInlineText =
          typeof newestEdit.inlineTextContent === 'string' && !chosenRelPath
            ? newestEdit.inlineTextContent
            : undefined;
        const created = await enqueueDriveFileCreate(
          engine,
          options.durableStore,
          {
            name: conflictCopyName,
            parentId,
            mimeType: newestEdit.mimeType ?? conflict?.mimeType ?? null,
            localRelPath: chosenRelPath,
            ...(chosenInlineText !== undefined ? { textContent: chosenInlineText } : {}),
            byteSize: newestEdit.byteSize,
            contentSha256: newestEdit.contentSha256,
            localDeviceName: deviceLabel,
            localModifiedAt: dateIso,
            collisionPolicy: 'create_only',
            conflictCopy: {
              baseName,
              deviceName: deviceLabel,
              dateIso,
              attempt: 0,
            },
            binaryFiles: options.binaryFiles,
            filesystem: options.filesystem,
            pendingUploadsDir: options.pendingUploadsDir,
            driveStore: options.driveStore,
          },
          driveStagingStore,
        );
        if (conflict && conflict.conflictKind !== 'edit_vs_remote_delete') {
          await syncServerFileLinkFromConflict(driveStagingStore, conflict);
        } else if (conflict?.conflictKind === 'edit_vs_remote_delete') {
          const foldedIds = new Set(followUpEdits.map((e) => e.id));
          const remainingSameItemOps = listFollowingQueuedSameItemOps(
            snapshot.items,
            record,
            conflict.itemId ?? null,
          ).filter((row) => !foldedIds.has(row.id));
          await remapRemainingFollowUpsToConflictCopy(
            options.durableStore,
            remainingSameItemOps,
            created.localItemId,
            created.record.id,
          );
        }
        const discardedRecords: PendingChangeRecord[] = [record];
        for (const edit of followUpEdits.reverse()) {
          await driveStagingStore.deleteConflictByPendingChangeId(edit.id);
          await engine.discardItem(edit.id);
          discardedRecords.push(edit);
        }
        await driveStagingStore.deleteConflictByPendingChangeId(pendingChangeId);
        await engine.discardItem(pendingChangeId);
        await cleanupConflictArtifacts(conflict, options, chosenRelPath);
        const afterSnapshot = await engine.refreshSnapshot();
        const remainingConflicts = await driveStagingStore.listConflicts();
        await cleanupStagedFilesForDiscardedRecords(
          discardedRecords,
          afterSnapshot.items,
          remainingConflicts,
          options,
        );
        return {
          conflictCopyName,
          replacementRecord: created.record,
        };
      }
    }

    // On `name_collision`, `conflict.serverWriteEtag` belongs to the colliding target item,
    // NOT the source item being renamed — always use the source item's ETag!
    const sourceWriteEtag = isNameCollision
      ? await resolveSourceWriteEtagForKeepBoth(
          driveStagingStore,
          payload.itemId,
          payload.expectedWriteEtag,
          record.ifMatch,
        )
      : ((isStrongETag(conflict?.serverWriteEtag) ? conflict.serverWriteEtag.trim() : null) ??
        (await resolveSourceWriteEtagForKeepBoth(
          driveStagingStore,
          payload.itemId,
          payload.expectedWriteEtag,
          record.ifMatch,
        )));
    const { renameJobId: _oldJob, jobMissingRetries: _oldRetries, ...restPayload } = payload;
    const updated = await engine.retryItem(pendingChangeId, {
      idempotencyKey: newIdempotencyKey(),
      ifMatch: sourceWriteEtag,
      payload: {
        ...restPayload,
        name: conflictCopyName,
        expectedWriteEtag: sourceWriteEtag,
        forceOverwrite: !isNameCollision,
        conflictCopy: {
          baseName,
          deviceName: deviceLabel,
          dateIso,
          attempt: 0,
        },
      } satisfies DriveItemRenamePayload,
    });
    await driveStagingStore.deleteConflictByPendingChangeId(pendingChangeId);
    await cleanupConflictArtifacts(conflict, options);
    if (!updated) {
      return null;
    }
    return {
      conflictCopyName,
      replacementRecord: updated,
    };
  }

  if (record.action === DRIVE_PENDING_ACTIONS.ITEM_MOVE) {
    const payload = record.payload as DriveItemMovePayload;
    const baseName = payload.conflictCopy?.baseName ?? conflict?.itemName ?? payload.name;
    const conflictCopyName = formatDriveConflictCopyName(baseName, deviceLabel, dateIso, 0);
    const isNameCollision = conflict?.conflictKind === 'name_collision';

    // On a content move_conflict / version_conflict / edit_vs_remote_delete with follow-up
    // queued FILE_EDITs, upload the newest local edit as a separate conflict copy in the
    // destination folder and leave the server's file untouched (matching Rust Case C).
    if (!isNameCollision) {
      const followUpEdits = listFollowingQueuedFileEdits(
        snapshot.items,
        record,
        conflict?.itemId ?? null,
      );
      if (followUpEdits.length > 0) {
        const newestEdit = followUpEdits[followUpEdits.length - 1]!.payload as DriveFileEditPayload;
        const parentId = payload.destinationId ?? conflict?.parentId ?? newestEdit.parentId ?? null;
        const chosenRelPath = newestEdit.localRelPath ?? null;
        const chosenInlineText =
          typeof newestEdit.inlineTextContent === 'string' && !chosenRelPath
            ? newestEdit.inlineTextContent
            : undefined;
        const created = await enqueueDriveFileCreate(
          engine,
          options.durableStore,
          {
            name: conflictCopyName,
            parentId,
            mimeType: newestEdit.mimeType ?? conflict?.mimeType ?? null,
            localRelPath: chosenRelPath,
            ...(chosenInlineText !== undefined ? { textContent: chosenInlineText } : {}),
            byteSize: newestEdit.byteSize,
            contentSha256: newestEdit.contentSha256,
            localDeviceName: deviceLabel,
            localModifiedAt: dateIso,
            collisionPolicy: 'create_only',
            conflictCopy: {
              baseName,
              deviceName: deviceLabel,
              dateIso,
              attempt: 0,
            },
            binaryFiles: options.binaryFiles,
            filesystem: options.filesystem,
            pendingUploadsDir: options.pendingUploadsDir,
            driveStore: options.driveStore,
          },
          driveStagingStore,
        );
        if (conflict && conflict.conflictKind !== 'edit_vs_remote_delete') {
          await syncServerFileLinkFromConflict(driveStagingStore, conflict);
        } else if (conflict?.conflictKind === 'edit_vs_remote_delete') {
          const foldedIds = new Set(followUpEdits.map((e) => e.id));
          const remainingSameItemOps = listFollowingQueuedSameItemOps(
            snapshot.items,
            record,
            conflict.itemId ?? null,
          ).filter((row) => !foldedIds.has(row.id));
          await remapRemainingFollowUpsToConflictCopy(
            options.durableStore,
            remainingSameItemOps,
            created.localItemId,
            created.record.id,
          );
        }
        const discardedRecords: PendingChangeRecord[] = [record];
        for (const edit of followUpEdits.reverse()) {
          await driveStagingStore.deleteConflictByPendingChangeId(edit.id);
          await engine.discardItem(edit.id);
          discardedRecords.push(edit);
        }
        await driveStagingStore.deleteConflictByPendingChangeId(pendingChangeId);
        await engine.discardItem(pendingChangeId);
        await cleanupConflictArtifacts(conflict, options, chosenRelPath);
        const afterSnapshot = await engine.refreshSnapshot();
        const remainingConflicts = await driveStagingStore.listConflicts();
        await cleanupStagedFilesForDiscardedRecords(
          discardedRecords,
          afterSnapshot.items,
          remainingConflicts,
          options,
        );
        return {
          conflictCopyName,
          replacementRecord: created.record,
        };
      }
    }

    // On `name_collision`, `conflict.serverWriteEtag` belongs to the colliding item in the
    // destination folder — use the source item's ETag for the pre-move rename!
    const sourceWriteEtag = isNameCollision
      ? await resolveSourceWriteEtagForKeepBoth(
          driveStagingStore,
          payload.itemId,
          payload.expectedWriteEtag,
          record.ifMatch,
        )
      : ((isStrongETag(conflict?.serverWriteEtag) ? conflict.serverWriteEtag.trim() : null) ??
        (await resolveSourceWriteEtagForKeepBoth(
          driveStagingStore,
          payload.itemId,
          payload.expectedWriteEtag,
          record.ifMatch,
        )));
    const {
      moveJobId: _oldMoveJob,
      conflictRenameJobId: _oldRenameJob,
      jobMissingRetries: _oldRetries,
      ...restPayload
    } = payload;
    const updated = await engine.retryItem(pendingChangeId, {
      idempotencyKey: newIdempotencyKey(),
      ifMatch: sourceWriteEtag,
      payload: {
        ...restPayload,
        name: conflictCopyName,
        expectedWriteEtag: sourceWriteEtag,
        forceOverwrite: !isNameCollision,
        conflictRenamePending: true,
        conflictCopy: {
          baseName,
          deviceName: deviceLabel,
          dateIso,
          attempt: 0,
        },
      } satisfies DriveItemMovePayload,
    });
    await driveStagingStore.deleteConflictByPendingChangeId(pendingChangeId);
    await cleanupConflictArtifacts(conflict, options);
    if (!updated) {
      return null;
    }
    return {
      conflictCopyName,
      replacementRecord: updated,
    };
  }

  return null;
}

export function getDriveConflictSnapshotFromRecord(
  conflictsByPendingId: Readonly<Record<string, DriveConflictSnapshot>>,
  record: PendingChangeRecord,
): DriveConflictSnapshot | null {
  return conflictsByPendingId[record.id] ?? null;
}
