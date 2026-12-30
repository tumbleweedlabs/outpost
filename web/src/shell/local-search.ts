/*
 * Lazy-loaded local-first Unified Search engine across all six Apps.
 *
 * Dynamically imported by `HeaderSearch` so it adds zero bytes to the static
 * entry or `/mail` JS bundles. Queries the active Workspace session cache
 * (`session.cache.listRecords` / `listSnapshots`, memoized per open search
 * session via `session.cache.getRevision()` to avoid repeated IDB scans on
 * every keystroke) and merges with warm TanStack Query RAM data (which wins
 * over stale IDB snapshots after edits and serves as the full fallback when
 * browser caching is disabled).
 */
import type { InfiniteData, QueryClient } from '@tanstack/react-query';
import type { components } from '../api/schema';
import type { CacheApp, CacheRecord, QuerySnapshot } from '../cache/types';
import type { HighlightedText, HighlightSpan } from '../components/ui/highlighted-text';
import { addDays } from '../lib/civil-date';
import { todayKey } from '../lib/date-time';
import { normalizeCanonicalTag } from '../lib/tags';
import { workspaceSessionHost } from '../session/host';
import type { WorkspaceSessionCache } from '../session/ports';
import type { SearchPillar } from './search-entries';
export {
  buildSearchMergeAnchor,
  mergeSearchGroups,
  type PillarMergeInput,
  type SearchMergeAnchor,
} from './search-merge';
import {
  lexSearchTokens,
  parseQueryOperators,
  type ParsedOperator,
  type SearchMailAccount,
} from './search-operators';

type MailConversationSummary = components['schemas']['MailConversationSummary'];
type MailConversation = components['schemas']['MailConversation'];
type MailMessageSummary = components['schemas']['MailMessageSummary'];
type MailMessageDetail = components['schemas']['MailMessageDetail'];
type MailFolder = components['schemas']['MailFolderResource'];
type MailSearchHit = components['schemas']['MailSearchHit'];
type MailAddress = components['schemas']['MailAddress'];
type CalendarResource = components['schemas']['CalendarResource'];
type CalendarEventResource = components['schemas']['CalendarEventResource'];
type CalendarSearchHit = components['schemas']['CalendarSearchHit'];
type AddressBook = components['schemas']['AddressBook'];
type ContactSummary = components['schemas']['ContactSummary'];
type ContactOutput = components['schemas']['ContactOutputBody'];
type ContactSearchHit = components['schemas']['ContactSearchHit'];
type TaskColumn = components['schemas']['ColumnResource'];
type TaskResource = components['schemas']['TaskResource'];
type TaskSearchHit = components['schemas']['TaskSearchHit'];
type DriveItem = components['schemas']['Item'];
type DriveListing = components['schemas']['Listing'];
type DriveSearchHit = components['schemas']['SearchHit'];
type ListedNote = components['schemas']['ListedNote'];
type NoteBatchItem = components['schemas']['NoteBatchItem'];
type NoteDocument = components['schemas']['NoteDocument'];
type NoteFolderList = components['schemas']['NoteFolderList'];
type NoteList = components['schemas']['NoteList'];
type NoteSearchHit = components['schemas']['NoteSearchHit'];

export type LocalSearchCache = Pick<
  WorkspaceSessionCache,
  'getRevision' | 'listRecords' | 'listSnapshots'
>;

export interface LocalSearchParams {
  readonly userID: string;
  readonly query: string;
  readonly pillars: readonly SearchPillar[];
  readonly limit: number;
  readonly scopedPillar?: SearchPillar;
  readonly timezone: string;
  readonly mailAccounts?: readonly SearchMailAccount[];
  readonly queryClient: QueryClient;
  readonly cache?: LocalSearchCache | null;
  readonly now?: () => Date;
}

export interface LocalSearchResults {
  readonly mail: MailSearchHit[];
  readonly calendar: CalendarSearchHit[];
  readonly contacts: ContactSearchHit[];
  readonly tasks: TaskSearchHit[];
  readonly drive: DriveSearchHit[];
  readonly notes: NoteSearchHit[];
  readonly noteFolders?: NoteFolderList;
}

// Per-open-session IDB record cache so typing additional characters filters
// in memory instead of re-reading IndexedDB on every keystroke.
interface IdbSessionCache {
  readonly userID: string;
  readonly cacheRef: LocalSearchCache;
  readonly sessionToken: symbol;
  readonly generation: number;
  readonly syncSeq: bigint | undefined;
  readonly entryCount: number;
  readonly totalBytes: number;
  readonly records: Map<string, CacheRecord[]>;
  readonly snapshots: Map<CacheApp, QuerySnapshot[]>;
}

let idbSessionCache: IdbSessionCache | null = null;

export function clearLocalSearchSessionCache(): void {
  idbSessionCache = null;
}

interface ParsedLocalQuery {
  readonly positiveTerms: readonly string[];
  readonly negatedTerms: readonly string[];
  readonly operators: readonly ParsedOperator[];
}

function parseLocalQuery(
  query: string,
  pillars: readonly SearchPillar[],
  scopedPillar: SearchPillar | undefined,
  mailAccounts: readonly SearchMailAccount[] | undefined,
): ParsedLocalQuery {
  const opResult = parseQueryOperators(query, pillars, {
    mailAccounts,
    scope: scopedPillar,
    acceptAnyMailInAccount: scopedPillar === 'mail',
  });
  const opSpans = new Set(opResult.operators.map((op) => `${op.start}:${op.end}`));
  const lexemes = lexSearchTokens(query);
  const positiveTerms: string[] = [];
  const negatedTerms: string[] = [];

  for (const lex of lexemes) {
    if (opSpans.has(`${lex.start}:${lex.end}`)) continue;
    const lowered = lex.text.trim().toLowerCase();
    if (!lowered) continue;
    if (lex.negated) negatedTerms.push(lowered);
    else positiveTerms.push(lowered);
  }
  return { positiveTerms, negatedTerms, operators: opResult.operators };
}

/**
 * Lowercases `text` per Unicode code point while preserving an exact index map
 * back to original code-point positions, preventing highlight shifts on
 * length-changing case folds (such as Turkish `İ` -> `i\u0307`) and astral chars.
 */
function buildCodePointLowerMap(text: string): { lower: string; lowerIndexToCp: Int32Array } {
  const chars = Array.from(text);
  const folded: string[] = new Array(chars.length);
  let totalLen = 0;
  for (let i = 0; i < chars.length; i += 1) {
    const piece = chars[i]!.toLowerCase();
    folded[i] = piece;
    totalLen += piece.length;
  }
  const lower = folded.join('');
  const lowerIndexToCp = new Int32Array(totalLen + 1);
  let pos = 0;
  for (let cp = 0; cp < chars.length; cp += 1) {
    const len = folded[cp]!.length;
    for (let k = 0; k < len; k += 1) lowerIndexToCp[pos + k] = cp;
    pos += len;
  }
  lowerIndexToCp[totalLen] = chars.length;
  return { lower, lowerIndexToCp };
}

export function buildHighlightedText(
  text: string,
  positiveTerms: readonly string[],
): HighlightedText {
  if (!text || positiveTerms.length === 0) return { text, spans: [] };
  const { lower, lowerIndexToCp } = buildCodePointLowerMap(text);
  const spans: HighlightSpan[] = [];
  for (const term of positiveTerms) {
    if (!term) continue;
    let pos = 0;
    while (pos < lower.length) {
      const found = lower.indexOf(term, pos);
      if (found < 0) break;
      const start = lowerIndexToCp[found] ?? 0;
      const end = lowerIndexToCp[Math.min(found + term.length, lower.length)] ?? start;
      if (end > start) spans.push({ start, end });
      pos = found + term.length;
    }
  }
  if (spans.length <= 1) return { text, spans };
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: HighlightSpan[] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  return { text, spans: merged };
}

function buildSnippet(
  rawText: string | undefined,
  positiveTerms: readonly string[],
  maxChars = 120,
): HighlightedText | undefined {
  if (!rawText) return undefined;
  const cleaned = rawText.replace(/\s+/g, ' ').trim();
  if (!cleaned || positiveTerms.length === 0) return undefined;

  const { lower, lowerIndexToCp } = buildCodePointLowerMap(cleaned);
  let firstMatchLower = -1;
  for (const term of positiveTerms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (firstMatchLower < 0 || idx < firstMatchLower)) firstMatchLower = idx;
  }
  if (firstMatchLower < 0) return undefined;

  const chars = Array.from(cleaned);
  const firstMatchCp = lowerIndexToCp[firstMatchLower] ?? 0;
  let start = Math.max(0, firstMatchCp - Math.floor(maxChars * 0.35));
  if (start > 0) {
    while (start < firstMatchCp && chars[start] !== ' ') start += 1;
    if (start < firstMatchCp && chars[start] === ' ') start += 1;
  }
  let end = Math.min(chars.length, start + maxChars);
  if (end < chars.length) {
    let trimmedEnd = end;
    while (trimmedEnd > firstMatchCp && chars[trimmedEnd - 1] !== ' ') trimmedEnd -= 1;
    if (trimmedEnd > firstMatchCp) end = trimmedEnd - 1;
  }
  const prefix = start > 0 ? '…' : '';
  const suffix = end < chars.length ? '…' : '';
  const slice = `${prefix}${chars.slice(start, end).join('')}${suffix}`;
  return buildHighlightedText(slice, positiveTerms);
}

function scoreFieldMatch(field: string, terms: readonly string[], weight: number): number {
  if (!field || terms.length === 0) return 0;
  const lower = field.toLowerCase();
  let score = 0;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx < 0) continue;
    if (lower === term) score += weight * 4;
    else if (idx === 0) score += weight * 3;
    else if (/[\s/_.-]/.test(lower[idx - 1] ?? '')) score += weight * 2;
    else score += weight;
  }
  return score;
}

function matchesAllTerms(haystackLower: string, query: ParsedLocalQuery): boolean {
  for (const neg of query.negatedTerms) {
    if (haystackLower.includes(neg)) return false;
  }
  for (const pos of query.positiveTerms) {
    if (!haystackLower.includes(pos)) return false;
  }
  return true;
}

function matchesTagFilter(
  itemTags: readonly string[] | undefined,
  canonicalTag: string,
  negated: boolean,
): boolean {
  const tags = itemTags ?? [];
  const has = tags.some((raw) => {
    const norm = normalizeCanonicalTag(raw) ?? raw.toLowerCase();
    return norm === canonicalTag || norm.startsWith(canonicalTag + '/');
  });
  return negated ? !has : has;
}

function isMarkdownFilename(name: string): boolean {
  return /\.(?:md|markdown)$/i.test(name);
}

function isPathInsideNoteFolders(path: string, noteFolders: readonly { path: string }[]): boolean {
  const norm = path.replace(/^\/+|\/+$/g, '').toLowerCase();
  for (const folder of noteFolders) {
    const folderNorm = folder.path.replace(/^\/+|\/+$/g, '').toLowerCase();
    if (!folderNorm) continue;
    if (norm === folderNorm || norm.startsWith(folderNorm + '/')) return true;
  }
  return false;
}

function deriveMediaCategory(item: Pick<DriveItem, 'kind' | 'mime_type' | 'name'>): string {
  if (item.kind === 'folder') return 'folder';
  const mime = (item.mime_type ?? '').toLowerCase();
  const ext = item.name.includes('.')
    ? item.name.slice(item.name.lastIndexOf('.') + 1).toLowerCase()
    : '';
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (ext === 'md' || ext === 'markdown' || mime === 'text/markdown') return 'markdown';
  if (['xls', 'xlsx', 'ods', 'csv', 'tsv'].includes(ext)) return 'spreadsheet';
  if (['ppt', 'pptx', 'odp', 'key'].includes(ext)) return 'presentation';
  if (['doc', 'docx', 'odt', 'rtf', 'pages'].includes(ext)) return 'document';
  if (['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar'].includes(ext)) return 'archive';
  if (
    [
      'js',
      'ts',
      'tsx',
      'jsx',
      'go',
      'py',
      'rs',
      'java',
      'c',
      'cpp',
      'h',
      'rb',
      'sh',
      'json',
      'yaml',
      'yml',
      'toml',
      'sql',
      'html',
      'css',
    ].includes(ext)
  )
    return 'code';
  if (mime.startsWith('text/') || ext === 'txt') return 'text';
  return 'other';
}

function formatContactName(
  c: Pick<
    ContactSummary,
    'display_name' | 'first_name' | 'middle_name' | 'last_name' | 'organization' | 'email'
  >,
): string {
  if (c.display_name?.trim()) return c.display_name.trim();
  const parts = [c.first_name, c.middle_name, c.last_name].filter((s) => Boolean(s?.trim()));
  if (parts.length > 0) return parts.join(' ');
  return c.organization?.trim() || c.email?.trim() || '';
}

function parseTimestampMs(raw: string | undefined): number {
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isoDatePrefix(raw: string | undefined): string {
  if (!raw) return '';
  const m = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1]! : '';
}

function normalizeDateOp(value: string): string {
  return value.replaceAll('/', '-');
}

// ============================================================================
// 1. Mail local search
// ============================================================================

interface NormalizedMailCandidate {
  readonly id: string;
  readonly thread_id: string;
  readonly account_id: string;
  readonly folder_id: string;
  readonly folder_name: string;
  readonly folder_role: string;
  readonly subject: string;
  readonly snippet: string;
  readonly textBody: string;
  readonly from?: MailAddress;
  readonly participants: readonly MailAddress[];
  readonly to?: readonly MailAddress[];
  readonly has_attachments: boolean;
  readonly has_html: boolean;
  readonly is_draft: boolean;
  readonly is_flagged: boolean;
  readonly is_pinned: boolean;
  readonly is_read: boolean;
  readonly received_at: string;
  readonly sort_at: string;
  readonly size_bytes: number;
  readonly etag: string;
  readonly uid: number;
  readonly searchText?: string;
}

function isMailConversationDetail(data: unknown): data is MailConversation {
  return Boolean(
    data &&
    typeof data === 'object' &&
    'messages' in data &&
    Array.isArray((data as MailConversation).messages),
  );
}

function isMailConversationSummary(data: unknown): data is MailConversationSummary {
  return Boolean(data && typeof data === 'object' && 'latest_message_id' in data);
}

function isMailMessageRecord(data: unknown): data is MailMessageSummary | MailMessageDetail {
  return Boolean(data && typeof data === 'object' && 'folder_id' in data && 'received_at' in data);
}

function folderContextFromMailListKey(
  queryKey: readonly unknown[],
  folderMap: ReadonlyMap<string, MailFolder>,
): { folder_id: string; folder_name: string; folder_role: string } {
  // Standard list query keys: ['mail', userID, 'conversations' | 'messages', accountID, folderID, view]
  if (queryKey[2] !== 'conversations' && queryKey[2] !== 'messages') {
    return { folder_id: '', folder_name: '', folder_role: '' };
  }
  const folderID = typeof queryKey[4] === 'string' ? queryKey[4] : '';
  const view = typeof queryKey[5] === 'string' ? queryKey[5] : '';
  const folder = folderID ? folderMap.get(folderID) : undefined;
  const role =
    folder?.role ||
    (view === 'trash' ? 'trash' : view === 'spam' ? 'spam' : view === 'sent' ? 'sent' : '');
  return {
    folder_id: folder?.id ?? folderID,
    folder_name: folder?.display_name ?? '',
    folder_role: role,
  };
}

function collectLocalMail(
  userID: string,
  queryClient: QueryClient,
  convRecords: readonly CacheRecord[],
  msgRecords: readonly CacheRecord[],
  snapshots: readonly QuerySnapshot[],
): NormalizedMailCandidate[] {
  const folderMap = new Map<string, MailFolder>();
  for (const snap of snapshots) {
    if (
      snap.queryKey[0] === 'mail' &&
      snap.queryKey[1] === userID &&
      snap.queryKey[2] === 'folders' &&
      Array.isArray(snap.data)
    ) {
      for (const f of snap.data as MailFolder[]) folderMap.set(f.id, f);
    }
  }
  const cachedFolders = queryClient.getQueryData<MailFolder[]>(['mail', userID, 'folders']);
  for (const f of cachedFolders ?? []) folderMap.set(f.id, f);

  const byId = new Map<string, NormalizedMailCandidate>();
  const threadIndex = new Map<string, string>(); // thread_id -> canonical id

  const upsert = (candidate: NormalizedMailCandidate, preferOverExisting: boolean) => {
    const existingById = byId.get(candidate.id);
    if (existingById) {
      if (
        preferOverExisting ||
        candidate.textBody.length > existingById.textBody.length ||
        (!existingById.to && candidate.to)
      ) {
        byId.set(candidate.id, {
          ...existingById,
          ...candidate,
          folder_id: candidate.folder_id || existingById.folder_id,
          folder_name: candidate.folder_name || existingById.folder_name,
          folder_role: candidate.folder_role || existingById.folder_role,
          snippet: candidate.snippet || existingById.snippet,
          textBody: candidate.textBody || existingById.textBody,
          to: candidate.to ?? existingById.to,
        });
      } else if (!existingById.folder_role && candidate.folder_role) {
        byId.set(candidate.id, {
          ...existingById,
          folder_id: candidate.folder_id || existingById.folder_id,
          folder_name: candidate.folder_name || existingById.folder_name,
          folder_role: candidate.folder_role,
        });
      }
      if (candidate.thread_id) threadIndex.set(candidate.thread_id, candidate.id);
      return;
    }
    if (candidate.thread_id && threadIndex.has(candidate.thread_id)) {
      const existingId = threadIndex.get(candidate.thread_id)!;
      if (preferOverExisting) {
        byId.delete(existingId);
        byId.set(candidate.id, candidate);
        threadIndex.set(candidate.thread_id, candidate.id);
      }
      return;
    }
    byId.set(candidate.id, candidate);
    if (candidate.thread_id && !threadIndex.has(candidate.thread_id)) {
      threadIndex.set(candidate.thread_id, candidate.id);
    }
  };

  const addMessage = (
    m: MailMessageSummary | MailMessageDetail,
    searchText?: string,
    prefer = false,
    fallbackFolder?: { folder_id: string; folder_name: string; folder_role: string },
  ) => {
    const folder = folderMap.get(m.folder_id);
    const detail = 'text_body' in m ? m : undefined;
    upsert(
      {
        id: m.id,
        thread_id: m.thread_id || '',
        account_id: m.account_id,
        folder_id: m.folder_id || fallbackFolder?.folder_id || '',
        folder_name: folder?.display_name ?? fallbackFolder?.folder_name ?? '',
        folder_role: folder?.role ?? fallbackFolder?.folder_role ?? '',
        subject: m.subject ?? '',
        snippet: m.snippet ?? '',
        textBody: detail?.text_body ?? '',
        from: m.from,
        participants: m.from ? [m.from] : [],
        to: detail?.to ?? m.to ?? undefined,
        has_attachments: Boolean(m.has_attachments),
        has_html: Boolean(m.has_html),
        is_draft: Boolean(m.is_draft),
        is_flagged: Boolean(m.is_flagged),
        is_pinned: Boolean(m.is_pinned),
        is_read: Boolean(m.is_read),
        received_at: m.received_at ?? '',
        sort_at: m.sort_at ?? m.received_at ?? '',
        size_bytes: m.size_bytes ?? 0,
        etag: m.etag ?? '',
        uid: m.uid ?? 0,
        searchText,
      },
      prefer,
    );
  };

  const addConversation = (
    c: MailConversationSummary | MailConversation,
    searchText?: string,
    prefer = false,
    fallbackFolder?: { folder_id: string; folder_name: string; folder_role: string },
  ) => {
    if (isMailConversationDetail(c)) {
      const msgs = c.messages ?? [];
      const latest = msgs[0];
      const allTo = msgs.flatMap((m) => m.to ?? []);
      const allFrom = msgs.map((m) => m.from).filter((a): a is MailAddress => Boolean(a));
      const folder = latest ? folderMap.get(latest.folder_id) : undefined;
      upsert(
        {
          id: latest?.id || c.id,
          thread_id: c.id,
          account_id: c.account_id,
          folder_id: latest?.folder_id ?? fallbackFolder?.folder_id ?? '',
          folder_name: folder?.display_name ?? fallbackFolder?.folder_name ?? '',
          folder_role: folder?.role ?? fallbackFolder?.folder_role ?? '',
          subject: c.subject ?? '',
          snippet: latest?.snippet ?? '',
          textBody: msgs
            .map((m) => m.snippet || '')
            .filter(Boolean)
            .join(' '),
          from: latest?.from ?? allFrom[0],
          participants: allFrom,
          to: allTo.length > 0 ? allTo : undefined,
          has_attachments: msgs.some((m) => m.has_attachments),
          has_html: msgs.some((m) => m.has_html),
          is_draft: Boolean(latest?.is_draft),
          is_flagged: msgs.some((m) => m.is_flagged),
          is_pinned: msgs.some((m) => m.is_pinned),
          is_read: msgs.every((m) => m.is_read),
          received_at: latest?.received_at ?? '',
          sort_at: latest?.received_at ?? '',
          size_bytes: latest?.size_bytes ?? 0,
          etag: latest?.etag ?? '',
          uid: 0,
          searchText,
        },
        prefer,
      );
      return;
    }
    if (isMailConversationSummary(c)) {
      const primaryFrom = c.from ?? c.participants?.[0];
      upsert(
        {
          id: c.latest_message_id || c.id,
          thread_id: c.id,
          account_id: c.account_id,
          folder_id: fallbackFolder?.folder_id ?? '',
          folder_name: fallbackFolder?.folder_name ?? '',
          folder_role: fallbackFolder?.folder_role ?? '',
          subject: c.subject ?? '',
          snippet: c.snippet ?? '',
          textBody: '',
          from: primaryFrom,
          participants: c.participants ?? (primaryFrom ? [primaryFrom] : []),
          to: undefined,
          has_attachments: Boolean(c.has_attachments),
          has_html: false,
          is_draft: Boolean(c.has_draft && c.id.startsWith('drf_')),
          is_flagged: Boolean(c.is_flagged),
          is_pinned: Boolean(c.is_pinned),
          is_read: Boolean(c.is_read),
          received_at: c.latest_at ?? '',
          sort_at: c.sort_at ?? c.latest_at ?? '',
          size_bytes: 0,
          etag: '',
          uid: 0,
          searchText,
        },
        prefer,
      );
    }
  };

  // 1. Seed from IndexedDB records and persisted snapshots first.
  for (const rec of msgRecords) {
    if (isMailMessageRecord(rec.data)) addMessage(rec.data, rec.searchText, false);
  }
  for (const rec of convRecords) {
    addConversation(rec.data as MailConversationSummary | MailConversation, rec.searchText, false);
  }
  for (const snap of snapshots) {
    const qk = snap.queryKey;
    if (qk[0] !== 'mail' || qk[1] !== userID) continue;
    const folderCtx = folderContextFromMailListKey(qk, folderMap);
    if (qk[2] === 'conversations' || (qk[2] === 'views' && qk[3] === 'conversations')) {
      const data = snap.data as
        | InfiniteData<{ items?: MailConversationSummary[] | null }>
        | undefined;
      for (const page of data?.pages ?? []) {
        for (const item of page?.items ?? []) addConversation(item, undefined, false, folderCtx);
      }
    } else if (qk[2] === 'messages' || (qk[2] === 'views' && qk[3] === 'messages')) {
      const data = snap.data as InfiniteData<{ items?: MailMessageSummary[] | null }> | undefined;
      for (const page of data?.pages ?? []) {
        for (const item of page?.items ?? []) addMessage(item, undefined, false, folderCtx);
      }
    } else if (qk[2] === 'conversation' && isMailConversationDetail(snap.data)) {
      addConversation(snap.data, undefined, false);
    } else if (qk[2] === 'message' && isMailMessageRecord(snap.data)) {
      addMessage(snap.data, undefined, false);
    }
  }

  // 2. Overlay fresher in-memory TanStack Query data (wins over stale IDB snapshots).
  // Process non-trash/non-spam lists before trash/spam lists so a live conversation
  // keeps its active folder role if present in both, while Trash/Spam-only items get tagged.
  const convListQueries = [
    ...queryClient.getQueryCache().findAll({ queryKey: ['mail', userID, 'conversations'] }),
    ...queryClient
      .getQueryCache()
      .findAll({ queryKey: ['mail', userID, 'views', 'conversations'] }),
  ];
  for (const q of convListQueries) {
    const folderCtx = folderContextFromMailListKey(q.queryKey, folderMap);
    const isTrashOrSpam = folderCtx.folder_role === 'trash' || folderCtx.folder_role === 'spam';
    const data = q.state.data as
      | InfiniteData<{ items?: MailConversationSummary[] | null }>
      | undefined;
    for (const page of data?.pages ?? []) {
      for (const item of page?.items ?? []) {
        addConversation(item, undefined, !isTrashOrSpam, folderCtx);
      }
    }
  }
  const msgListQueries = [
    ...queryClient.getQueryCache().findAll({ queryKey: ['mail', userID, 'messages'] }),
    ...queryClient.getQueryCache().findAll({ queryKey: ['mail', userID, 'views', 'messages'] }),
  ];
  for (const q of msgListQueries) {
    const folderCtx = folderContextFromMailListKey(q.queryKey, folderMap);
    const data = q.state.data as InfiniteData<{ items?: MailMessageSummary[] | null }> | undefined;
    for (const page of data?.pages ?? []) {
      for (const item of page?.items ?? []) addMessage(item, undefined, true, folderCtx);
    }
  }
  const convDetailQueries = queryClient
    .getQueryCache()
    .findAll({ queryKey: ['mail', userID, 'conversation'] });
  for (const q of convDetailQueries) {
    if (isMailConversationDetail(q.state.data)) addConversation(q.state.data, undefined, true);
  }
  const msgDetailQueries = queryClient
    .getQueryCache()
    .findAll({ queryKey: ['mail', userID, 'message'] });
  for (const q of msgDetailQueries) {
    if (isMailMessageRecord(q.state.data)) addMessage(q.state.data, undefined, true);
  }

  return [...byId.values()];
}

function matchesMailOperators(
  item: NormalizedMailCandidate,
  operators: readonly ParsedOperator[],
  mailAccounts: readonly SearchMailAccount[] | undefined,
): boolean {
  // Mirror `internal/mail/search_query.go:111`: exclude Trash and Spam unless the
  // query explicitly specifies an `in:` (including `in:anywhere`) or `folder:` scope.
  const hasExplicitFolderScope = operators.some(
    (op) => (op.key === 'in' || op.key === 'folder') && !op.negated,
  );
  const roleLower = item.folder_role.toLowerCase();
  if (!hasExplicitFolderScope && (roleLower === 'trash' || roleLower === 'spam')) {
    return false;
  }

  for (const op of operators) {
    if (!op.pillars.includes('mail')) return false;
    const val = op.canonicalValue.toLowerCase();
    const neg = op.negated;
    switch (op.key) {
      case 'is': {
        if (val === 'unread') {
          if (neg ? !item.is_read : item.is_read) return false;
        } else if (val === 'read') {
          if (neg ? item.is_read : !item.is_read) return false;
        } else if (val === 'flagged' || val === 'starred') {
          if (neg ? item.is_flagged : !item.is_flagged) return false;
        } else {
          return false;
        }
        break;
      }
      case 'has': {
        if (val === 'attachments') {
          if (neg ? item.has_attachments : !item.has_attachments) return false;
        }
        break;
      }
      case 'from': {
        // Match only the displayed message's sender (`item.from`), matching server semantics.
        const senderText = [item.from?.name, item.from?.address]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        const match = senderText.includes(val);
        if (neg ? match : !match) return false;
        break;
      }
      case 'to': {
        if (!item.to) return false;
        const toText = item.to
          .flatMap((a) => [a.name, a.address])
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        const match = toText.includes(val);
        if (neg ? match : !match) return false;
        break;
      }
      case 'with': {
        const addrs = [
          item.from?.address,
          ...item.participants.map((p) => p.address),
          ...(item.to ?? []).map((a) => a.address),
        ]
          .filter((a): a is string => Boolean(a))
          .map((a) => a.toLowerCase());
        if (addrs.length === 0) return false;
        const match = addrs.includes(val);
        if (neg ? match : !match) return false;
        break;
      }
      case 'account': {
        const acct = mailAccounts?.find((a) => a.id === item.account_id);
        const match =
          item.account_id.toLowerCase() === val ||
          (acct
            ? acct.name.toLowerCase().includes(val) || acct.email.toLowerCase().includes(val)
            : false);
        if (neg ? match : !match) return false;
        break;
      }
      case 'in': {
        if (val === 'anywhere') break;
        const isRole = ['inbox', 'sent', 'drafts', 'archive', 'trash', 'spam', 'snoozed'].includes(
          val,
        );
        if (isRole) {
          if (!roleLower) return false;
          const match = roleLower === val;
          if (neg ? match : !match) return false;
        } else {
          const acct = mailAccounts?.find((a) => a.id === item.account_id);
          const match =
            item.account_id.toLowerCase() === val ||
            (acct ? acct.name.toLowerCase() === val || acct.email.toLowerCase() === val : false);
          if (neg ? match : !match) return false;
        }
        break;
      }
      case 'folder': {
        if (!item.folder_name) return false;
        const match = item.folder_name.toLowerCase().includes(val);
        if (neg ? match : !match) return false;
        break;
      }
      case 'before': {
        const date = isoDatePrefix(item.received_at || item.sort_at);
        if (!date) return false;
        const match = date < normalizeDateOp(val);
        if (neg ? match : !match) return false;
        break;
      }
      case 'after': {
        const date = isoDatePrefix(item.received_at || item.sort_at);
        if (!date) return false;
        const match = date >= normalizeDateOp(val);
        if (neg ? match : !match) return false;
        break;
      }
      default:
        return false;
    }
  }
  return true;
}

function searchLocalMail(
  candidates: readonly NormalizedMailCandidate[],
  query: ParsedLocalQuery,
  limit: number,
  mailAccounts: readonly SearchMailAccount[] | undefined,
): MailSearchHit[] {
  const scored: Array<{ score: number; ts: number; item: NormalizedMailCandidate }> = [];
  for (const item of candidates) {
    if (!matchesMailOperators(item, query.operators, mailAccounts)) continue;
    const senderText = [
      item.from?.name,
      item.from?.address,
      ...item.participants.flatMap((p) => [p.name, p.address]),
    ]
      .filter(Boolean)
      .join(' ');
    const haystack = [item.subject, senderText, item.snippet, item.textBody, item.searchText]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (!matchesAllTerms(haystack, query)) continue;

    const score =
      scoreFieldMatch(item.subject, query.positiveTerms, 10) +
      scoreFieldMatch(senderText, query.positiveTerms, 5) +
      scoreFieldMatch(item.snippet || item.textBody, query.positiveTerms, 2) +
      (query.positiveTerms.length === 0 ? 1 : 0);

    scored.push({
      score,
      ts: parseTimestampMs(item.sort_at || item.received_at),
      item,
    });
  }

  scored.sort((a, b) => b.score - a.score || b.ts - a.ts || a.item.id.localeCompare(b.item.id));
  return scored.slice(0, limit).map(({ item }) => ({
    id: item.id,
    account_id: item.account_id,
    etag: item.etag,
    folder_id: item.folder_id,
    folder_name: item.folder_name,
    folder_role: item.folder_role,
    from: item.from,
    has_attachments: item.has_attachments,
    has_html: item.has_html,
    is_answered: false,
    is_draft: item.is_draft,
    is_flagged: item.is_flagged,
    is_pinned: item.is_pinned,
    is_read: item.is_read,
    received_at: item.received_at,
    size_bytes: item.size_bytes,
    snippet: item.snippet,
    sort_at: item.sort_at,
    subject: item.subject,
    subject_highlight: buildHighlightedText(item.subject, query.positiveTerms),
    excerpt: buildSnippet(item.snippet || item.textBody, query.positiveTerms),
    thread_id: item.thread_id,
    to: item.to ? [...item.to] : null,
    uid: item.uid,
  }));
}

// ============================================================================
// 2. Calendar local search
// ============================================================================

function searchLocalCalendar(
  userID: string,
  queryClient: QueryClient,
  eventRecords: readonly CacheRecord[],
  calRecords: readonly CacheRecord[],
  snapshots: readonly QuerySnapshot[],
  query: ParsedLocalQuery,
  limit: number,
  nowMs: number,
): CalendarSearchHit[] {
  if (query.operators.length > 0) return [];
  if (query.positiveTerms.length === 0) return [];

  const calNameById = new Map<string, string>();
  for (const rec of calRecords) {
    const cal = rec.data as CalendarResource | undefined;
    if (cal?.id && cal?.name) calNameById.set(cal.id, cal.name);
  }
  for (const snap of snapshots) {
    if (
      snap.queryKey[0] === 'calendar' &&
      snap.queryKey[1] === userID &&
      snap.queryKey[2] === 'calendars' &&
      Array.isArray(snap.data)
    ) {
      for (const cal of snap.data as CalendarResource[]) {
        if (cal?.id && cal?.name) calNameById.set(cal.id, cal.name);
      }
    }
  }
  const cachedCals = queryClient.getQueryData<CalendarResource[]>([
    'calendar',
    userID,
    'calendars',
  ]);
  for (const cal of cachedCals ?? []) {
    if (cal?.id && cal?.name) calNameById.set(cal.id, cal.name);
  }

  // Merge occurrences by (event.id, recurrence_id || start), letting QueryClient RAM
  // overwrite stale IDB records after edits, then collapse recurring series to the
  // occurrence closest to `nowMs`.
  const occByKey = new Map<string, { event: CalendarEventResource; searchText?: string }>();
  const occKey = (e: CalendarEventResource) => `${e.id}|${e.recurrence_id ?? e.start}`;
  for (const rec of eventRecords) {
    const ev = rec.data as CalendarEventResource | undefined;
    if (ev?.id && ev?.start) occByKey.set(occKey(ev), { event: ev, searchText: rec.searchText });
  }
  for (const snap of snapshots) {
    if (
      snap.queryKey[0] === 'calendar' &&
      snap.queryKey[1] === userID &&
      snap.queryKey[2] === 'occurrences'
    ) {
      const data = snap.data as { items?: CalendarEventResource[] | null } | undefined;
      for (const ev of data?.items ?? []) {
        if (ev?.id && ev?.start) occByKey.set(occKey(ev), { event: ev });
      }
    }
  }
  const occQueries = queryClient
    .getQueryCache()
    .findAll({ queryKey: ['calendar', userID, 'occurrences'] });
  for (const q of occQueries) {
    const data = q.state.data as { items?: CalendarEventResource[] | null } | undefined;
    for (const ev of data?.items ?? []) {
      if (ev?.id && ev?.start) occByKey.set(occKey(ev), { event: ev });
    }
  }

  const bestByEventId = new Map<
    string,
    { event: CalendarEventResource; searchText?: string; dist: number; upcoming: boolean }
  >();
  for (const { event, searchText } of occByKey.values()) {
    const startMs = parseTimestampMs(event.start);
    const upcoming = startMs >= nowMs;
    const dist = Math.abs(startMs - nowMs);
    const prev = bestByEventId.get(event.id);
    if (!prev) {
      bestByEventId.set(event.id, { event, searchText, dist, upcoming });
      continue;
    }
    if (upcoming !== prev.upcoming) {
      if (upcoming) bestByEventId.set(event.id, { event, searchText, dist, upcoming });
      continue;
    }
    if (dist < prev.dist) {
      bestByEventId.set(event.id, { event, searchText, dist, upcoming });
    }
  }

  const scored: Array<{
    score: number;
    dist: number;
    event: CalendarEventResource;
    calName: string;
    location: string;
    description: string;
  }> = [];
  for (const { event, searchText, dist } of bestByEventId.values()) {
    const calName = calNameById.get(event.calendar_id) ?? '';
    const details = event.occurrence_details;
    const location = details?.location ?? '';
    const description = details?.description ?? '';
    const haystack = [event.summary, location, description, calName, searchText]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (!matchesAllTerms(haystack, query)) continue;

    const score =
      scoreFieldMatch(event.summary ?? '', query.positiveTerms, 10) +
      scoreFieldMatch(location, query.positiveTerms, 4) +
      scoreFieldMatch(description, query.positiveTerms, 2) +
      scoreFieldMatch(calName, query.positiveTerms, 1);

    scored.push({
      score,
      dist,
      event,
      calName,
      location,
      description,
    });
  }

  scored.sort(
    (a, b) => b.score - a.score || a.dist - b.dist || a.event.id.localeCompare(b.event.id),
  );
  return scored.slice(0, limit).map(({ event, calName, location, description }) => ({
    id: event.id,
    calendar_id: event.calendar_id,
    calendar: calName,
    start: event.start,
    recurrence_id: event.recurrence_id,
    summary_highlight: buildHighlightedText(event.summary ?? '', query.positiveTerms),
    snippet: buildSnippet(location || description, query.positiveTerms),
  }));
}

// ============================================================================
// 3. Contacts local search
// ============================================================================

function searchLocalContacts(
  userID: string,
  queryClient: QueryClient,
  contactRecords: readonly CacheRecord[],
  bookRecords: readonly CacheRecord[],
  snapshots: readonly QuerySnapshot[],
  query: ParsedLocalQuery,
  limit: number,
): ContactSearchHit[] {
  if (query.operators.length > 0) return [];
  if (query.positiveTerms.length === 0) return [];

  const bookNameById = new Map<string, string>();
  for (const rec of bookRecords) {
    const b = rec.data as AddressBook | undefined;
    if (b?.id && b?.name) bookNameById.set(b.id, b.name);
  }
  for (const snap of snapshots) {
    if (
      snap.queryKey[0] === 'contacts' &&
      snap.queryKey[1] === userID &&
      snap.queryKey[2] === 'books'
    ) {
      const data = snap.data as InfiniteData<{ items?: AddressBook[] | null }> | undefined;
      for (const page of data?.pages ?? []) {
        for (const b of page?.items ?? []) if (b?.id && b?.name) bookNameById.set(b.id, b.name);
      }
    }
  }
  const booksData = queryClient.getQueryData<InfiniteData<{ items?: AddressBook[] | null }>>([
    'contacts',
    userID,
    'books',
  ]);
  for (const page of booksData?.pages ?? []) {
    for (const b of page?.items ?? []) {
      if (b?.id && b?.name) bookNameById.set(b.id, b.name);
    }
  }

  const byId = new Map<string, { contact: ContactSummary | ContactOutput; searchText?: string }>();
  // 1. Seed from IDB records and persisted snapshots.
  for (const rec of contactRecords) {
    const c = rec.data as ContactSummary | ContactOutput | undefined;
    if (c?.id) byId.set(c.id, { contact: c, searchText: rec.searchText });
  }
  for (const snap of snapshots) {
    if (snap.queryKey[0] !== 'contacts' || snap.queryKey[1] !== userID) continue;
    if (snap.queryKey[2] === 'list') {
      const data = snap.data as InfiniteData<{ items?: ContactSummary[] | null }> | undefined;
      if (!Array.isArray(data?.pages)) continue;
      for (const page of data.pages) {
        for (const item of page?.items ?? []) {
          if (item?.id && !byId.has(item.id)) byId.set(item.id, { contact: item });
        }
      }
    } else if (snap.queryKey[2] === 'card') {
      const data = snap.data as { card?: ContactOutput } | undefined;
      if (data?.card?.id) byId.set(data.card.id, { contact: data.card });
    }
  }
  // 2. Overlay fresher QueryClient RAM list summaries (keep IDB `details` only when `etag` matches).
  const listQueries = queryClient
    .getQueryCache()
    .findAll({ queryKey: ['contacts', userID, 'list'] });
  for (const q of listQueries) {
    const data = q.state.data as InfiniteData<{ items?: ContactSummary[] | null }> | undefined;
    if (!Array.isArray(data?.pages)) continue;
    for (const page of data.pages) {
      for (const item of page?.items ?? []) {
        if (!item?.id) continue;
        const prev = byId.get(item.id);
        const prevDetails =
          prev &&
          'details' in prev.contact &&
          Array.isArray(prev.contact.details) &&
          prev.contact.etag === item.etag
            ? prev.contact.details
            : undefined;
        byId.set(item.id, {
          contact: prevDetails ? { ...item, details: prevDetails } : item,
        });
      }
    }
  }
  // 3. Full QueryClient cards are always freshest and richest.
  const cardQueries = queryClient
    .getQueryCache()
    .findAll({ queryKey: ['contacts', userID, 'card'] });
  for (const q of cardQueries) {
    const data = q.state.data as { card?: ContactOutput } | undefined;
    if (data?.card?.id) byId.set(data.card.id, { contact: data.card });
  }

  const scored: Array<{
    score: number;
    name: string;
    contact: ContactSummary | ContactOutput;
    emails: string[];
    secondaryParts: string[];
  }> = [];
  for (const { contact, searchText } of byId.values()) {
    const name = formatContactName(contact);
    const details = 'details' in contact && Array.isArray(contact.details) ? contact.details : [];
    const detailValues = details.map((d) => d.value).filter(Boolean);
    const emails = [
      ...(contact.email ? [contact.email] : []),
      ...details.filter((d) => d.kind === 'EMAIL').map((d) => d.value),
    ].filter((v, idx, arr) => Boolean(v) && arr.indexOf(v) === idx);
    const secondaryParts = [
      ...emails,
      contact.phone,
      contact.organization,
      contact.department,
      ...detailValues,
    ].filter((s): s is string => Boolean(s));

    const haystack = [name, ...secondaryParts, searchText].filter(Boolean).join(' ').toLowerCase();
    if (!matchesAllTerms(haystack, query)) continue;

    const score =
      scoreFieldMatch(name, query.positiveTerms, 10) +
      scoreFieldMatch(emails.join(' '), query.positiveTerms, 6) +
      scoreFieldMatch(contact.organization ?? '', query.positiveTerms, 4) +
      scoreFieldMatch(secondaryParts.join(' '), query.positiveTerms, 2);

    scored.push({
      score,
      name,
      contact,
      emails,
      secondaryParts,
    });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score || a.name.localeCompare(b.name) || a.contact.id.localeCompare(b.contact.id),
  );
  return scored.slice(0, limit).map(({ name, contact, emails, secondaryParts }) => {
    const matchedSecondary = secondaryParts.find((part) => {
      const lower = part.toLowerCase();
      return query.positiveTerms.some((t) => lower.includes(t));
    });
    return {
      id: contact.id,
      address_book_id: contact.address_book_id,
      address_book: bookNameById.get(contact.address_book_id) ?? '',
      emails,
      name_highlight: buildHighlightedText(name, query.positiveTerms),
      organization: contact.organization ?? '',
      snippet: matchedSecondary
        ? buildHighlightedText(matchedSecondary, query.positiveTerms)
        : undefined,
    };
  });
}

// ============================================================================
// 4. Tasks local search
// ============================================================================

interface TaskCandidate {
  readonly task: TaskResource;
  readonly parentRef?: string;
  readonly parentTitle?: string;
  readonly searchText?: string;
}

const EXACT_TASK_REF_RE = /^t-0*([1-9]\d*)$/i;
const PARTIAL_TASK_REF_RE = /^t-(\d+)$/i;
const BARE_POSITIVE_INT_RE = /^0*([1-9]\d*)$/;

function matchesTaskOperators(
  task: TaskResource,
  col: TaskColumn | undefined,
  operators: readonly ParsedOperator[],
  today: string,
): boolean {
  const isDone = Boolean(task.completed_at) || col?.role === 'done';
  let hasArchivePositive = false;
  let hasTrashPositive = false;

  for (const op of operators) {
    if (!op.pillars.includes('tasks')) return false;
    const val = op.canonicalValue.toLowerCase();
    const neg = op.negated;
    switch (op.key) {
      case 'in': {
        if (val === 'archive') {
          if (!neg) hasArchivePositive = true;
          const inArch = Boolean(task.archived_at);
          if (neg ? inArch : !inArch) return false;
        } else if (val === 'trash') {
          if (!neg) hasTrashPositive = true;
          const inTrash = Boolean(task.deleted_at);
          if (neg ? inTrash : !inTrash) return false;
        } else {
          return false;
        }
        break;
      }
      case 'is': {
        if (val === 'open') {
          if (neg ? !isDone : isDone) return false;
        } else if (val === 'done') {
          if (neg ? isDone : !isDone) return false;
        } else if (val === 'blocked') {
          const blocked = Boolean(
            task.is_blocked || (task.waiting_on && task.waiting_on.length > 0),
          );
          if (neg ? blocked : !blocked) return false;
        } else if (val === 'recurring') {
          const rec = Boolean(task.has_recurrence);
          if (neg ? rec : !rec) return false;
        } else {
          return false;
        }
        break;
      }
      case 'priority': {
        const match = (task.priority ?? 'none') === val;
        if (neg ? match : !match) return false;
        break;
      }
      case 'column': {
        const name = (col?.name ?? '').toLowerCase();
        const match = Boolean(name && name.includes(val));
        if (neg ? match : !match) return false;
        break;
      }
      case 'tag': {
        if (!matchesTagFilter(task.tags ?? undefined, val, neg)) return false;
        break;
      }
      case 'due': {
        const due = task.due_date ?? '';
        let match = false;
        if (val === 'today') match = due === today;
        else if (val === 'tomorrow') match = due === addDays(today, 1);
        else if (val === 'overdue') match = Boolean(due && due < today && !isDone);
        else if (val === 'week') match = Boolean(due && due >= today && due <= addDays(today, 7));
        else if (val === 'none') match = !due;
        else match = due === normalizeDateOp(val);
        if (neg ? match : !match) return false;
        break;
      }
      case 'before': {
        const due = task.due_date ?? '';
        if (!due) return false;
        const target =
          val === 'today' ? today : val === 'tomorrow' ? addDays(today, 1) : normalizeDateOp(val);
        const match = due < target;
        if (neg ? match : !match) return false;
        break;
      }
      case 'after': {
        const due = task.due_date ?? '';
        if (!due) return false;
        const target =
          val === 'today' ? today : val === 'tomorrow' ? addDays(today, 1) : normalizeDateOp(val);
        const match = due >= target;
        if (neg ? match : !match) return false;
        break;
      }
      default:
        return false;
    }
  }

  if (!hasArchivePositive && task.archived_at) return false;
  if (!hasTrashPositive && task.deleted_at) return false;
  return true;
}

function isTaskFresher(incoming: TaskResource, existing: TaskResource): boolean {
  if (
    typeof incoming.version === 'number' &&
    typeof existing.version === 'number' &&
    incoming.version !== existing.version
  ) {
    return incoming.version > existing.version;
  }
  const incTs = parseTimestampMs(incoming.updated_at);
  const extTs = parseTimestampMs(existing.updated_at);
  if (incTs !== extTs) return incTs > extTs;
  return true;
}

function searchLocalTasks(
  userID: string,
  queryClient: QueryClient,
  taskRecords: readonly CacheRecord[],
  colRecords: readonly CacheRecord[],
  snapshots: readonly QuerySnapshot[],
  rawQuery: string,
  query: ParsedLocalQuery,
  scopedPillar: SearchPillar | undefined,
  timezone: string,
  limit: number,
  nowDate: Date,
): TaskSearchHit[] {
  const colById = new Map<string, TaskColumn>();
  for (const rec of colRecords) {
    const c = rec.data as TaskColumn | undefined;
    if (c?.id) colById.set(c.id, c);
  }
  for (const snap of snapshots) {
    if (
      snap.queryKey[0] === 'tasks' &&
      snap.queryKey[1] === userID &&
      snap.queryKey[2] === 'columns' &&
      Array.isArray(snap.data)
    ) {
      for (const c of snap.data as TaskColumn[]) if (c?.id) colById.set(c.id, c);
    }
  }
  const colQueries = queryClient
    .getQueryCache()
    .findAll({ queryKey: ['tasks', userID, 'columns'] });
  for (const q of colQueries) {
    const items = q.state.data as TaskColumn[] | undefined;
    for (const c of items ?? []) if (c?.id) colById.set(c.id, c);
  }

  const byId = new Map<string, TaskCandidate>();
  const addTask = (
    task: TaskResource,
    preferOverExisting: boolean,
    parent?: Pick<TaskResource, 'ref' | 'title'>,
    searchText?: string,
  ) => {
    if (!task?.id) return;
    const prev = byId.get(task.id);
    if (!prev || (preferOverExisting && isTaskFresher(task, prev.task))) {
      byId.set(task.id, {
        task,
        parentRef: parent?.ref ?? prev?.parentRef,
        parentTitle: parent?.title ?? task.parent_title ?? prev?.parentTitle,
        // Drop stale IDB searchText when overwriting with fresher RAM task data.
        searchText: preferOverExisting ? undefined : searchText,
      });
    }
    for (const sub of task.subtasks ?? []) {
      addTask(sub, preferOverExisting, { ref: task.ref, title: task.title });
    }
  };

  // 1. Seed from IDB records and persisted snapshots.
  for (const rec of taskRecords) {
    addTask(rec.data as TaskResource, false, undefined, rec.searchText);
  }
  for (const snap of snapshots) {
    if (snap.queryKey[0] !== 'tasks' || snap.queryKey[1] !== userID) continue;
    if (snap.queryKey[2] === 'list' && Array.isArray(snap.data)) {
      for (const t of snap.data as TaskResource[]) addTask(t, false);
    } else if (snap.queryKey[2] === 'paged') {
      const data = snap.data as InfiniteData<{ items?: TaskResource[] | null }> | undefined;
      for (const page of data?.pages ?? []) {
        for (const t of page?.items ?? []) addTask(t, false);
      }
    } else if (snap.queryKey[2] === 'detail') {
      const task = snap.data as TaskResource | undefined;
      if (task?.id) addTask(task, false);
    }
  }
  // 2. Overlay fresher in-memory QueryClient data (wins over stale IDB snapshots after edits).
  const pagedQueries = queryClient
    .getQueryCache()
    .findAll({ queryKey: ['tasks', userID, 'paged'] });
  for (const q of pagedQueries) {
    const data = q.state.data as InfiniteData<{ items?: TaskResource[] | null }> | undefined;
    for (const page of data?.pages ?? []) {
      for (const t of page?.items ?? []) addTask(t, true);
    }
  }
  const listQueries = queryClient.getQueryCache().findAll({ queryKey: ['tasks', userID, 'list'] });
  for (const q of listQueries) {
    const items = q.state.data as TaskResource[] | undefined;
    for (const t of items ?? []) addTask(t, true);
  }
  const detailQueries = queryClient
    .getQueryCache()
    .findAll({ queryKey: ['tasks', userID, 'detail'] });
  for (const q of detailQueries) {
    const task = q.state.data as TaskResource | undefined;
    if (task?.id) addTask(task, true);
  }

  const today = todayKey({ timezone }, nowDate);
  const trimmedQ = rawQuery.trim();
  const exactRefMatch =
    query.operators.length === 0 && query.negatedTerms.length === 0
      ? trimmedQ.match(EXACT_TASK_REF_RE)
      : null;
  const scopedBareNumMatch =
    scopedPillar === 'tasks' && query.operators.length === 0 && query.negatedTerms.length === 0
      ? trimmedQ.match(BARE_POSITIVE_INT_RE)
      : null;
  const pinnedTaskNumber = exactRefMatch
    ? Number(exactRefMatch[1])
    : scopedBareNumMatch
      ? Number(scopedBareNumMatch[1])
      : null;
  const partialRefMatch =
    query.operators.length === 0 && query.negatedTerms.length === 0
      ? trimmedQ.match(PARTIAL_TASK_REF_RE)
      : null;
  const partialRefPrefix = partialRefMatch ? `t-${partialRefMatch[1]}` : null;

  const scored: Array<{
    pinned: boolean;
    score: number;
    taskNum: number;
    task: TaskResource;
    col: TaskColumn | undefined;
    isDone: boolean;
    parentRef?: string;
    parentTitle?: string;
  }> = [];
  for (const { task, parentRef, parentTitle, searchText } of byId.values()) {
    const col = colById.get(task.column_id);
    if (!matchesTaskOperators(task, col, query.operators, today)) continue;

    const refLower = (task.ref ?? '').toLowerCase();
    const isPinned = pinnedTaskNumber !== null && task.task_number === pinnedTaskNumber;
    const isPartialRefHit = Boolean(partialRefPrefix && refLower.startsWith(partialRefPrefix));

    const tagsText = (task.tags ?? []).join(' ');
    const haystack = [task.title, task.description, tagsText, searchText]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    const textMatches = matchesAllTerms(haystack, query);
    if (!isPinned && !isPartialRefHit && !textMatches) continue;

    const isDone = Boolean(task.completed_at) || col?.role === 'done';
    const score =
      (isPinned ? 1000 : 0) +
      (isPartialRefHit ? 200 : 0) +
      scoreFieldMatch(task.title ?? '', query.positiveTerms, 10) +
      scoreFieldMatch(tagsText, query.positiveTerms, 4) +
      scoreFieldMatch(task.description ?? '', query.positiveTerms, 2) +
      (query.positiveTerms.length === 0 ? 1 : 0);

    scored.push({
      pinned: isPinned,
      score,
      taskNum: task.task_number ?? 0,
      task,
      col,
      isDone,
      parentRef,
      parentTitle,
    });
  }

  scored.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (partialRefPrefix && !a.pinned && !b.pinned) {
      if (a.taskNum !== b.taskNum) return a.taskNum - b.taskNum;
    }
    return b.score - a.score || a.taskNum - b.taskNum || a.task.id.localeCompare(b.task.id);
  });
  return scored.slice(0, limit).map(({ pinned, task, col, isDone, parentRef, parentTitle }) => ({
    id: task.id,
    task_number: task.task_number,
    ref: task.ref,
    parent_id: task.parent_id,
    parent_ref: parentRef,
    parent_title: parentTitle,
    column_id: task.column_id,
    column_name: col?.name ?? '',
    column_role: col?.role,
    title: task.title,
    title_highlight: buildHighlightedText(task.title ?? '', query.positiveTerms),
    excerpt: buildSnippet(task.description, query.positiveTerms),
    priority: task.priority,
    due_date: task.due_date,
    due_time: task.due_time,
    start_date: task.start_date,
    return_date: task.return_date,
    has_recurrence: task.has_recurrence,
    is_done: isDone,
    pinned: pinned || undefined,
    archived_at: task.archived_at,
    deleted_at: task.deleted_at,
    tags: task.tags && task.tags.length > 0 ? [...task.tags] : undefined,
  }));
}

// ============================================================================
// 5. Notes local search
// ============================================================================

interface NormalizedNoteCandidate {
  readonly id: string;
  readonly title: string;
  readonly path: string;
  readonly rel_path?: string;
  readonly note_folder_id: string;
  readonly modified_at?: string;
  readonly content: string;
  readonly preview: string;
  readonly tags?: readonly string[];
  readonly searchText?: string;
}

function noteModifiedMs(iso?: string): number {
  if (!iso) return -Infinity;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

const NOTE_SOURCE_RANK = {
  idbList: 1,
  idbDoc: 2,
  memoryList: 3,
  memoryDoc: 4,
} as const;

interface RankedNoteCandidate extends NormalizedNoteCandidate {
  sourceRank: number;
}

function mergeNoteById(
  byId: Map<string, RankedNoteCandidate>,
  incoming: RankedNoteCandidate,
): void {
  const prev = byId.get(incoming.id);
  if (!prev) {
    byId.set(incoming.id, incoming);
    return;
  }
  const prevMs = noteModifiedMs(prev.modified_at);
  const nextMs = noteModifiedMs(incoming.modified_at);
  if (nextMs > prevMs) {
    byId.set(incoming.id, {
      ...incoming,
      note_folder_id: incoming.note_folder_id || prev.note_folder_id,
    });
    return;
  }
  if (nextMs < prevMs) {
    return;
  }
  // Same version (or both timestamps absent): merge richer body/preview/tags
  // while letting the higher-priority source win on metadata.
  const incomingWins = incoming.sourceRank >= prev.sourceRank;
  const primary = incomingWins ? incoming : prev;
  const secondary = incomingWins ? prev : incoming;
  const content = primary.content || secondary.content;
  const preview = primary.preview || secondary.preview;
  const tags = primary.tags ?? secondary.tags;
  const filledContentFromSecondary = !primary.content && Boolean(secondary.content);
  byId.set(incoming.id, {
    ...primary,
    note_folder_id: primary.note_folder_id || secondary.note_folder_id,
    content,
    preview,
    tags,
    searchText: filledContentFromSecondary ? undefined : primary.searchText,
    sourceRank: Math.max(prev.sourceRank, incoming.sourceRank),
  });
}

function deduplicateNotesByPath(candidates: Iterable<RankedNoteCandidate>): RankedNoteCandidate[] {
  const bestByPath = new Map<string, RankedNoteCandidate>();
  const withoutPath: RankedNoteCandidate[] = [];
  for (const candidate of candidates) {
    if (!candidate.path) {
      withoutPath.push(candidate);
      continue;
    }
    const prev = bestByPath.get(candidate.path);
    if (!prev) {
      bestByPath.set(candidate.path, candidate);
      continue;
    }
    const prevMs = noteModifiedMs(prev.modified_at);
    const nextMs = noteModifiedMs(candidate.modified_at);
    if (
      nextMs > prevMs ||
      (nextMs === prevMs &&
        (candidate.sourceRank > prev.sourceRank ||
          (candidate.sourceRank === prev.sourceRank &&
            !prev.content &&
            Boolean(candidate.content))))
    ) {
      bestByPath.set(candidate.path, candidate);
    }
  }
  return [...bestByPath.values(), ...withoutPath];
}

function searchLocalNotes(
  userID: string,
  queryClient: QueryClient,
  noteRecords: readonly CacheRecord[],
  snapshots: readonly QuerySnapshot[],
  query: ParsedLocalQuery,
  limit: number,
): NoteSearchHit[] {
  const byId = new Map<string, RankedNoteCandidate>();

  // 1. Seed from IDB records and persisted snapshots, resolving by ID using modified_at.
  for (const rec of noteRecords) {
    const data = rec.data as Partial<NoteBatchItem & ListedNote> | undefined;
    if (!data?.id) continue;
    mergeNoteById(byId, {
      id: data.id,
      title: data.title ?? data.name?.replace(/\.(?:md|markdown)$/i, '') ?? '',
      path: data.path ?? '',
      rel_path: data.rel_path,
      note_folder_id: data.note_folder_id ?? '',
      modified_at: data.modified_at,
      content: typeof data.content === 'string' ? data.content : '',
      preview: typeof data.preview_markdown === 'string' ? data.preview_markdown : '',
      tags: Array.isArray(data.tags) ? data.tags : undefined,
      searchText: rec.searchText,
      sourceRank: NOTE_SOURCE_RANK.idbList,
    });
  }
  for (const snap of snapshots) {
    if (snap.queryKey[0] !== 'notes' || snap.queryKey[1] !== userID) continue;
    if (snap.queryKey[2] === 'list') {
      const data = snap.data as InfiniteData<NoteList> | undefined;
      for (const page of data?.pages ?? []) {
        for (const item of page?.items ?? []) {
          if (!item?.id) continue;
          mergeNoteById(byId, {
            id: item.id,
            title: item.title ?? '',
            path: item.path ?? '',
            rel_path: item.rel_path,
            note_folder_id: item.note_folder_id ?? '',
            modified_at: item.modified_at,
            content: '',
            preview: item.preview_markdown ?? '',
            sourceRank: NOTE_SOURCE_RANK.idbList,
          });
        }
      }
    } else if (snap.queryKey[2] === 'note') {
      const doc = snap.data as NoteDocument | undefined;
      if (!doc?.id || doc.in_note_folder === false) continue;
      mergeNoteById(byId, {
        id: doc.id,
        title: doc.title ?? '',
        path: doc.path ?? '',
        rel_path: doc.rel_path,
        note_folder_id: doc.note_folder_id ?? '',
        modified_at: doc.modified_at,
        content: doc.content ?? '',
        preview: '',
        sourceRank: NOTE_SOURCE_RANK.idbDoc,
      });
    }
  }

  // 2. Overlay fresher QueryClient list entries using modified_at resolution so a stale
  // folder list query cannot overwrite a newer list or document entry.
  const listQueries = queryClient.getQueryCache().findAll({ queryKey: ['notes', userID, 'list'] });
  for (const q of listQueries) {
    const data = q.state.data as InfiniteData<NoteList> | undefined;
    for (const page of data?.pages ?? []) {
      for (const item of page?.items ?? []) {
        if (!item?.id) continue;
        mergeNoteById(byId, {
          id: item.id,
          title: item.title ?? '',
          path: item.path ?? '',
          rel_path: item.rel_path,
          note_folder_id: item.note_folder_id ?? '',
          modified_at: item.modified_at,
          content: '',
          preview: item.preview_markdown ?? '',
          sourceRank: NOTE_SOURCE_RANK.memoryList,
        });
      }
    }
  }
  // 3. Overlay full QueryClient note documents (skip standalone Drive Markdown files).
  const docQueries = queryClient.getQueryCache().findAll({ queryKey: ['notes', userID, 'note'] });
  for (const q of docQueries) {
    const doc = q.state.data as NoteDocument | undefined;
    if (!doc?.id || doc.in_note_folder === false) continue;
    mergeNoteById(byId, {
      id: doc.id,
      title: doc.title ?? '',
      path: doc.path ?? '',
      rel_path: doc.rel_path,
      note_folder_id: doc.note_folder_id ?? '',
      modified_at: doc.modified_at,
      content: doc.content ?? '',
      preview: '',
      sourceRank: NOTE_SOURCE_RANK.memoryDoc,
    });
  }

  const dedupedNotes = deduplicateNotesByPath(byId.values());
  const scored: Array<{
    score: number;
    ts: number;
    note: NormalizedNoteCandidate;
    bodyText: string;
  }> = [];
  for (const note of dedupedNotes) {
    let opsOk = true;
    for (const op of query.operators) {
      if (!op.pillars.includes('notes')) {
        opsOk = false;
        break;
      }
      const val = op.canonicalValue.toLowerCase();
      const neg = op.negated;
      if (op.key === 'tag') {
        if (!note.tags) {
          if (!neg) {
            opsOk = false;
            break;
          }
        } else if (!matchesTagFilter(note.tags, val, neg)) {
          opsOk = false;
          break;
        }
      } else if (op.key === 'folder') {
        const folderPath = note.path.includes('/')
          ? note.path.slice(0, note.path.lastIndexOf('/')).toLowerCase()
          : '';
        const match =
          folderPath === val || folderPath.startsWith(val + '/') || folderPath.endsWith('/' + val);
        if (neg ? match : !match) {
          opsOk = false;
          break;
        }
      } else {
        opsOk = false;
        break;
      }
    }
    if (!opsOk) continue;

    const tagsText = (note.tags ?? []).join(' ');
    const bodyText = note.content || note.preview;
    const haystack = [note.title, note.path, tagsText, bodyText, note.searchText]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (!matchesAllTerms(haystack, query)) continue;

    const score =
      scoreFieldMatch(note.title, query.positiveTerms, 10) +
      scoreFieldMatch(tagsText, query.positiveTerms, 5) +
      scoreFieldMatch(note.path, query.positiveTerms, 4) +
      scoreFieldMatch(bodyText, query.positiveTerms, 2) +
      (query.positiveTerms.length === 0 ? 1 : 0);

    scored.push({
      score,
      ts: parseTimestampMs(note.modified_at),
      note,
      bodyText,
    });
  }

  scored.sort((a, b) => b.score - a.score || b.ts - a.ts || a.note.id.localeCompare(b.note.id));
  return scored.slice(0, limit).map(({ note, bodyText }) => ({
    id: note.id,
    note_folder_id: note.note_folder_id,
    path: note.path,
    path_highlight: buildHighlightedText(note.path, query.positiveTerms),
    title: note.title,
    title_highlight: buildHighlightedText(note.title, query.positiveTerms),
    snippet: buildSnippet(bodyText, query.positiveTerms),
    tags: note.tags && note.tags.length > 0 ? [...note.tags] : undefined,
    modified_at: note.modified_at,
  }));
}

// ============================================================================
// 6. Drive local search
// ============================================================================

function searchLocalDrive(
  userID: string,
  queryClient: QueryClient,
  driveRecords: readonly CacheRecord[],
  snapshots: readonly QuerySnapshot[],
  query: ParsedLocalQuery,
  limit: number,
  excludedNoteIds: ReadonlySet<string>,
  noteFolders: NoteFolderList | undefined,
  dedupeNoteFolders: boolean,
): DriveSearchHit[] {
  const byId = new Map<string, { item: DriveItem; searchText?: string }>();
  // 1. Seed from IDB records and persisted snapshots.
  for (const rec of driveRecords) {
    const item = rec.data as DriveItem | undefined;
    if (item?.id) byId.set(item.id, { item, searchText: rec.searchText });
  }
  for (const snap of snapshots) {
    const key = snap.queryKey;
    if (key[0] !== 'drive' || key[1] !== userID || key[2] === 'tags' || key[2] === 'list') continue;
    const data = snap.data as InfiniteData<DriveListing> | undefined;
    if (!Array.isArray(data?.pages)) continue;
    for (const page of data.pages) {
      for (const item of page?.items ?? []) {
        if (item?.id && !byId.has(item.id)) byId.set(item.id, { item });
      }
    }
  }
  // 2. Overlay fresher QueryClient RAM items (wins over stale IDB snapshots after renames/moves/tags).
  const driveQueries = queryClient.getQueryCache().findAll({ queryKey: ['drive', userID] });
  for (const q of driveQueries) {
    const key = q.queryKey;
    if (key[2] === 'tags' || key[2] === 'list') continue;
    const data = q.state.data as InfiniteData<DriveListing> | undefined;
    if (!Array.isArray(data?.pages)) continue;
    for (const page of data.pages) {
      for (const item of page?.items ?? []) {
        if (item?.id) byId.set(item.id, { item });
      }
    }
  }

  let includeHidden = false;
  let onlyHidden = false;
  for (const op of query.operators) {
    if (op.key === 'is' && op.canonicalValue === 'hidden' && !op.negated) {
      includeHidden = true;
      onlyHidden = true;
    } else if (
      (op.key === 'include' || op.key === 'in') &&
      op.canonicalValue === 'hidden' &&
      !op.negated
    ) {
      includeHidden = true;
    }
  }

  const folders = noteFolders?.items ?? [];
  const scored: Array<{
    score: number;
    ts: number;
    item: DriveItem;
    mediaCategory: string;
    ext: string;
  }> = [];

  for (const { item, searchText } of byId.values()) {
    if (excludedNoteIds.has(item.id)) continue;
    if (
      dedupeNoteFolders &&
      item.kind === 'file' &&
      !item.hidden &&
      isMarkdownFilename(item.name) &&
      folders.length > 0
    ) {
      if (isPathInsideNoteFolders(item.path, folders)) continue;
    }
    if (onlyHidden && !item.hidden) continue;
    if (!includeHidden && item.hidden) continue;

    const mediaCategory = deriveMediaCategory(item);
    const ext =
      item.kind === 'file' && item.name.includes('.')
        ? item.name.slice(item.name.lastIndexOf('.') + 1).toLowerCase()
        : '';

    let opsOk = true;
    for (const op of query.operators) {
      if (!op.pillars.includes('drive')) {
        opsOk = false;
        break;
      }
      const val = op.canonicalValue.toLowerCase();
      const neg = op.negated;
      switch (op.key) {
        case 'is': {
          if (val === 'starred') {
            if (!item.starred) opsOk = false;
          } else if (val === 'hidden') {
            if (!item.hidden) opsOk = false;
          } else if (val === 'trash') {
            opsOk = false;
          } else {
            opsOk = false;
          }
          break;
        }
        case 'in': {
          if (val === 'hidden') break;
          opsOk = false;
          break;
        }
        case 'include': {
          if (val !== 'hidden' && val !== 'trash') opsOk = false;
          break;
        }
        case 'type': {
          const match =
            val === 'folder'
              ? item.kind === 'folder'
              : val === 'file'
                ? item.kind === 'file'
                : val.includes('/')
                  ? (item.mime_type ?? '').toLowerCase() === val
                  : mediaCategory === val;
          if (neg ? match : !match) opsOk = false;
          break;
        }
        case 'ext': {
          const match = Boolean(ext && ext === val);
          if (neg ? match : !match) opsOk = false;
          break;
        }
        case 'folder': {
          const parentPath = item.path.includes('/')
            ? item.path.slice(0, item.path.lastIndexOf('/')).toLowerCase()
            : '';
          const match =
            parentPath === val ||
            parentPath.startsWith(val + '/') ||
            parentPath.endsWith('/' + val);
          if (neg ? match : !match) opsOk = false;
          break;
        }
        case 'tag': {
          if (!matchesTagFilter(item.tags ?? undefined, val, neg)) opsOk = false;
          break;
        }
        default:
          opsOk = false;
      }
      if (!opsOk) break;
    }
    if (!opsOk) continue;

    const tagsText = (item.tags ?? []).join(' ');
    const haystack = [item.name, item.path, tagsText, searchText]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (!matchesAllTerms(haystack, query)) continue;

    const score =
      scoreFieldMatch(item.name, query.positiveTerms, 10) +
      scoreFieldMatch(tagsText, query.positiveTerms, 5) +
      scoreFieldMatch(item.path, query.positiveTerms, 4) +
      (query.positiveTerms.length === 0 ? 1 : 0);

    scored.push({
      score,
      ts: parseTimestampMs(item.modified_at),
      item,
      mediaCategory,
      ext,
    });
  }

  scored.sort((a, b) => b.score - a.score || b.ts - a.ts || a.item.id.localeCompare(b.item.id));
  return scored.slice(0, limit).map(({ item, mediaCategory, ext }) => ({
    id: item.id,
    kind: item.kind,
    name: item.name,
    path: item.path,
    parent_id: item.parent_id,
    hidden: Boolean(item.hidden),
    in_trash: false,
    starred: Boolean(item.starred),
    size_bytes: item.size_bytes ?? 0,
    modified_at: item.modified_at,
    media_category: mediaCategory,
    media_type: item.mime_type,
    extension: ext || undefined,
    name_highlight: buildHighlightedText(item.name, query.positiveTerms),
    path_highlight: buildHighlightedText(item.path, query.positiveTerms),
    tags: item.tags && item.tags.length > 0 ? [...item.tags] : undefined,
  }));
}

// ============================================================================
// Entry point
// ============================================================================

export async function searchLocalCache(params: LocalSearchParams): Promise<LocalSearchResults> {
  const {
    userID,
    query,
    pillars,
    limit,
    scopedPillar,
    timezone,
    mailAccounts,
    queryClient,
    now = () => new Date(),
  } = params;

  const empty: LocalSearchResults = {
    mail: [],
    calendar: [],
    contacts: [],
    tasks: [],
    drive: [],
    notes: [],
  };
  const trimmed = query.trim();
  if (!trimmed || pillars.length === 0) return empty;

  const parsed = parseLocalQuery(trimmed, pillars, scopedPillar, mailAccounts);
  if (parsed.positiveTerms.length === 0 && parsed.operators.length === 0) return empty;

  const cache: LocalSearchCache | null =
    params.cache !== undefined
      ? params.cache
      : userID
        ? (workspaceSessionHost.getSession(userID)?.cache ?? null)
        : null;

  const revision = cache ? await cache.getRevision().catch(() => null) : null;

  let sessionRecords: Map<string, CacheRecord[]> | null = null;
  let sessionSnapshots: Map<CacheApp, QuerySnapshot[]> | null = null;
  if (cache && revision) {
    if (
      !idbSessionCache ||
      idbSessionCache.userID !== userID ||
      idbSessionCache.cacheRef !== cache ||
      idbSessionCache.sessionToken !== revision.sessionToken ||
      idbSessionCache.generation !== revision.generation ||
      idbSessionCache.syncSeq !== revision.syncSeq ||
      idbSessionCache.entryCount !== revision.entryCount ||
      idbSessionCache.totalBytes !== revision.totalBytes
    ) {
      idbSessionCache = {
        userID,
        cacheRef: cache,
        sessionToken: revision.sessionToken,
        generation: revision.generation,
        syncSeq: revision.syncSeq,
        entryCount: revision.entryCount,
        totalBytes: revision.totalBytes,
        records: new Map(),
        snapshots: new Map(),
      };
    }
    sessionRecords = idbSessionCache.records;
    sessionSnapshots = idbSessionCache.snapshots;
  } else {
    idbSessionCache = null;
  }

  const wanted = new Set<SearchPillar>(pillars);
  const loadRecords = async (app: CacheApp, type: string): Promise<CacheRecord[]> => {
    if (!cache || !sessionRecords) return [];
    const cacheKey = `${app}:${type}`;
    const cached = sessionRecords.get(cacheKey);
    if (cached) return cached;
    try {
      const rows = await cache.listRecords(app, type);
      if (idbSessionCache?.records === sessionRecords) {
        sessionRecords.set(cacheKey, rows);
      }
      return rows;
    } catch {
      return [];
    }
  };
  const loadSnapshots = async (app: CacheApp): Promise<QuerySnapshot[]> => {
    if (!cache || !sessionSnapshots) return [];
    const cached = sessionSnapshots.get(app);
    if (cached) return cached;
    try {
      const rows = await cache.listSnapshots(app);
      if (idbSessionCache?.snapshots === sessionSnapshots) {
        sessionSnapshots.set(app, rows);
      }
      return rows;
    } catch {
      return [];
    }
  };

  const [
    mailConvRecs,
    mailMsgRecs,
    calEventRecs,
    calCalRecs,
    contactRecs,
    bookRecs,
    taskRecs,
    colRecs,
    noteRecs,
    driveRecs,
  ] = await Promise.all([
    wanted.has('mail') ? loadRecords('mail', 'mail_conversation') : Promise.resolve([]),
    wanted.has('mail') ? loadRecords('mail', 'mail_message') : Promise.resolve([]),
    wanted.has('calendar') ? loadRecords('calendar', 'event') : Promise.resolve([]),
    wanted.has('calendar') ? loadRecords('calendar', 'calendar') : Promise.resolve([]),
    wanted.has('contacts') ? loadRecords('contacts', 'contact') : Promise.resolve([]),
    wanted.has('contacts') ? loadRecords('contacts', 'address_book') : Promise.resolve([]),
    wanted.has('tasks') ? loadRecords('tasks', 'task') : Promise.resolve([]),
    wanted.has('tasks') ? loadRecords('tasks', 'column') : Promise.resolve([]),
    wanted.has('notes') ? loadRecords('notes', 'note') : Promise.resolve([]),
    wanted.has('drive') ? loadRecords('drive', 'item') : Promise.resolve([]),
  ]);

  // Fall back to persisted IDB query snapshots for any App whose structured
  // `records` have not been populated yet (e.g. cold reload right after visiting
  // an App before idle background hydration or warmup finishes). Notes always
  // merges persisted snapshots with structured records so a partial record cache
  // (for example, partial warmup hydration) never hides notes that only exist in
  // persisted list/note snapshots.
  const [mailSnaps, calSnaps, contactSnaps, taskSnaps, noteSnaps, driveSnaps] = await Promise.all([
    wanted.has('mail') && mailConvRecs.length === 0 && mailMsgRecs.length === 0
      ? loadSnapshots('mail')
      : Promise.resolve([]),
    wanted.has('calendar') && calEventRecs.length === 0
      ? loadSnapshots('calendar')
      : Promise.resolve([]),
    wanted.has('contacts') && contactRecs.length === 0
      ? loadSnapshots('contacts')
      : Promise.resolve([]),
    wanted.has('tasks') && taskRecs.length === 0 ? loadSnapshots('tasks') : Promise.resolve([]),
    wanted.has('notes') ? loadSnapshots('notes') : Promise.resolve([]),
    wanted.has('drive') && driveRecs.length === 0 ? loadSnapshots('drive') : Promise.resolve([]),
  ]);

  const nowDate = now();
  const noteFoldersSnap = noteSnaps.find(
    (s) => s.queryKey[0] === 'notes' && s.queryKey[1] === userID && s.queryKey[2] === 'folders',
  );
  const noteFolders =
    queryClient.getQueryData<NoteFolderList>(['notes', userID, 'folders']) ??
    (noteFoldersSnap?.data as NoteFolderList | undefined);

  const mail = wanted.has('mail')
    ? searchLocalMail(
        collectLocalMail(userID, queryClient, mailConvRecs, mailMsgRecs, mailSnaps),
        parsed,
        limit,
        mailAccounts,
      )
    : [];

  const calendar = wanted.has('calendar')
    ? searchLocalCalendar(
        userID,
        queryClient,
        calEventRecs,
        calCalRecs,
        calSnaps,
        parsed,
        limit,
        nowDate.getTime(),
      )
    : [];

  const contacts = wanted.has('contacts')
    ? searchLocalContacts(userID, queryClient, contactRecs, bookRecs, contactSnaps, parsed, limit)
    : [];

  const tasks = wanted.has('tasks')
    ? searchLocalTasks(
        userID,
        queryClient,
        taskRecs,
        colRecs,
        taskSnaps,
        trimmed,
        parsed,
        scopedPillar,
        timezone,
        limit,
        nowDate,
      )
    : [];

  const notes = wanted.has('notes')
    ? searchLocalNotes(userID, queryClient, noteRecs, noteSnaps, parsed, limit)
    : [];

  const excludedNoteIds = new Set(notes.map((n) => n.id));
  const drive = wanted.has('drive')
    ? searchLocalDrive(
        userID,
        queryClient,
        driveRecs,
        driveSnaps,
        parsed,
        limit,
        excludedNoteIds,
        noteFolders,
        wanted.has('notes'),
      )
    : [];

  return {
    mail,
    calendar,
    contacts,
    tasks,
    drive,
    notes,
    noteFolders,
  };
}
