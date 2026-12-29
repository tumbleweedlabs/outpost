import type { InfiniteData, QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { parseLatestSeq, recordQuerySeq } from '../api/query-seq';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import type { CacheRecordInput, UserCacheStore } from './types';
import {
  getWarmupRequestGate,
  hasFreshCachedQuery,
  isAbortError,
  isConstrainedNetwork,
  throwIfAborted,
  type WarmupTask,
  type WarmupTaskContext,
} from './warmup-types';

type MailAccount = components['schemas']['MailAccountResource'];
type MailFolder = components['schemas']['MailFolderResource'];
type MailViewResource = components['schemas']['MailViewResource'];
type MailConversationSummary = components['schemas']['MailConversationSummary'];
type MailMessageSummary = components['schemas']['MailMessageSummary'];
type MailConversation = components['schemas']['MailConversation'];
type MailMessageDetail = components['schemas']['MailMessageDetail'];
type MailMessageHTML = components['schemas']['MailMessageHTMLResource'];
type MailConversationPage = components['schemas']['PageMailConversationSummary'];
type MailMessagePage = components['schemas']['PageMailMessageSummary'];

export const MAIL_PREWARM_CONVERSATIONS_LIMIT = 50;
export const MAIL_RECENT_RESERVED_SLOTS = 25;
export const MAIL_LIST_PAGE_LIMIT = 50;
export const MAIL_HTML_INLINE_CID_CAPABILITY = 'mail_html_inline_cid';
const MAX_HTML_MESSAGES_PER_CONVERSATION = 3;
const BACKGROUND_HEADERS = { 'X-Outpost-Activity': 'background' } as const;

const INLINE_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
]);
const MAX_INLINE_DATA_CHARS = 48 * 1024 * 1024;
const PRIMARY_FOLDER_ROLES = ['inbox', 'sent', 'archive'] as const;

export const mailAccountsQueryKey = (userID: string) => ['mail', userID, 'accounts'] as const;
export const mailFoldersQueryKey = (userID: string) => ['mail', userID, 'folders'] as const;
export const mailViewsListQueryKey = (userID: string) =>
  ['mail', userID, 'views', 'list', 'enabled'] as const;
export const mailVIPsQueryKey = (userID: string) => ['mail', userID, 'vips'] as const;
export const mailViewConversationsQueryKey = (userID: string, viewID: string) =>
  ['mail', userID, 'views', 'conversations', viewID, '', '', '', ''] as const;
export const mailViewMessagesQueryKey = (userID: string, viewID: string) =>
  ['mail', userID, 'views', 'messages', viewID, '', '', '', ''] as const;
export const mailConversationsQueryKey = (userID: string, folderID: string, view: string) =>
  ['mail', userID, 'conversations', '', folderID, view] as const;
export const mailMessagesQueryKey = (userID: string, folderID: string, view: string) =>
  ['mail', userID, 'messages', '', folderID, view] as const;
export const mailConversationDetailQueryKey = (
  userID: string,
  threadID: string,
  includeTrash: boolean,
) =>
  [
    'mail',
    userID,
    'conversation',
    threadID,
    includeTrash ? 'with-trash' : 'without-trash',
  ] as const;
export const mailMessageDetailQueryKey = (userID: string, messageID: string) =>
  ['mail', userID, 'message', messageID] as const;
export const mailMessageHTMLQueryKey = (userID: string, messageID: string, loadRemote = false) =>
  ['mail', userID, 'message-html', messageID, loadRemote ? 'remote' : 'blocked'] as const;

function blobToDataURL(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    if (typeof FileReader !== 'undefined') {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error ?? new Error('Could not read inline image'));
      reader.readAsDataURL(blob);
      return;
    }
    void blob.arrayBuffer().then((buf) => {
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
      resolve(`data:${blob.type};base64,${btoa(bin)}`);
    }, reject);
  });
}

async function resolveRemainingInlineImages(
  doc: MailMessageHTML,
  signal: AbortSignal,
): Promise<MailMessageHTML> {
  const images = (doc.inline_images ?? []).filter(
    (image) => doc.html.includes(`"${image.url}"`) || doc.html.includes(`&#34;${image.url}&#34;`),
  );
  if (images.length === 0) return doc;
  let html = doc.html;
  let budget = Math.max(0, MAX_INLINE_DATA_CHARS - doc.html.length);
  for (const image of images) {
    throwIfAborted(signal);
    try {
      const response = await fetch(image.url, { credentials: 'same-origin', signal });
      if (!response.ok) continue;
      const blob = await response.blob();
      if (!INLINE_IMAGE_TYPES.has(blob.type)) continue;
      const dataURL = await blobToDataURL(blob);
      if (!dataURL.startsWith('data:image/')) continue;
      for (const quote of ['"', '&#34;']) {
        const needle = quote + image.url + quote;
        const parts = html.split(needle);
        const cost = (parts.length - 1) * dataURL.length;
        if (parts.length === 1 || cost > budget) continue;
        budget -= cost;
        html = parts.join(quote + dataURL + quote);
      }
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw error;
    }
  }
  return html === doc.html ? doc : { ...doc, html };
}

function conversationSearchText(c: MailConversationSummary): string {
  const parts: string[] = [];
  if (c.subject) parts.push(c.subject);
  if (c.snippet) parts.push(c.snippet);
  for (const p of c.participants ?? []) {
    if (p.name) parts.push(p.name);
    if (p.address) parts.push(p.address);
  }
  return parts.join(' ').trim();
}

function messageSearchText(m: MailMessageSummary): string {
  const parts: string[] = [];
  if (m.subject) parts.push(m.subject);
  if (m.snippet) parts.push(m.snippet);
  if (m.from?.name) parts.push(m.from.name);
  if (m.from?.address) parts.push(m.from.address);
  return parts.join(' ').trim();
}

async function storeMailSummaryRecords(
  store: UserCacheStore | null,
  records: readonly CacheRecordInput[],
): Promise<void> {
  if (!store || store.isDisabled() || records.length === 0) return;
  await store.putRecords(records, store.getGeneration()).catch(() => undefined);
}

interface CandidateRow {
  readonly id: string;
  readonly isUnread: boolean;
  readonly timestampMs: number;
}

function compareByRecency(a: CandidateRow, b: CandidateRow): number {
  if (b.timestampMs !== a.timestampMs) return b.timestampMs - a.timestampMs;
  return a.id.localeCompare(b.id);
}

function collectTopMailCandidates(
  queryClient: QueryClient,
  userID: string,
  grouping: boolean,
  limit: number,
): CandidateRow[] {
  const byID = new Map<string, CandidateRow>();
  const addCandidate = (row: CandidateRow) => {
    const existing = byID.get(row.id);
    if (!existing) {
      byID.set(row.id, row);
      return;
    }
    byID.set(row.id, {
      id: row.id,
      isUnread: existing.isUnread || row.isUnread,
      timestampMs: Math.max(existing.timestampMs, row.timestampMs),
    });
  };

  if (grouping) {
    const convQueries = [
      ...queryClient.getQueryCache().findAll({ queryKey: ['mail', userID, 'conversations'] }),
      ...queryClient
        .getQueryCache()
        .findAll({ queryKey: ['mail', userID, 'views', 'conversations'] }),
    ];
    for (const q of convQueries) {
      const data = q.state.data as InfiniteData<MailConversationPage> | undefined;
      for (const page of data?.pages ?? []) {
        for (const item of page.items ?? []) {
          if (!item.id || item.id.startsWith('drf_')) continue;
          const ts = Date.parse(item.latest_at || '');
          addCandidate({
            id: item.id,
            isUnread: item.unread_count > 0,
            timestampMs: Number.isFinite(ts) ? ts : 0,
          });
        }
      }
    }
  } else {
    const msgQueries = [
      ...queryClient.getQueryCache().findAll({ queryKey: ['mail', userID, 'messages'] }),
      ...queryClient.getQueryCache().findAll({ queryKey: ['mail', userID, 'views', 'messages'] }),
    ];
    for (const q of msgQueries) {
      const data = q.state.data as InfiniteData<MailMessagePage> | undefined;
      for (const page of data?.pages ?? []) {
        for (const item of page.items ?? []) {
          if (!item.id || item.id.startsWith('drf_')) continue;
          const ts = Date.parse(item.received_at || '');
          addCandidate({
            id: item.id,
            isUnread: !item.is_read,
            timestampMs: Number.isFinite(ts) ? ts : 0,
          });
        }
      }
    }
  }

  // Reserve half of the budget for the most recent conversations regardless of read
  // state so old unread mail cannot crowd out recently read threads, then fill the
  // rest prioritizing unread-first followed by recency.
  const allByRecency = [...byID.values()].sort(compareByRecency);
  const recentReserve = Math.min(limit, MAIL_RECENT_RESERVED_SLOTS);
  const chosen: CandidateRow[] = [];
  const chosenIDs = new Set<string>();

  for (const row of allByRecency.slice(0, recentReserve)) {
    chosen.push(row);
    chosenIDs.add(row.id);
  }
  const remainder = allByRecency
    .filter((row) => !chosenIDs.has(row.id))
    .sort((a, b) => {
      if (a.isUnread !== b.isUnread) return a.isUnread ? -1 : 1;
      return compareByRecency(a, b);
    });
  for (const row of remainder) {
    if (chosen.length >= limit) break;
    chosen.push(row);
  }
  return chosen;
}

function selectConversationInitialOpenMessages(
  conv: MailConversation,
): Array<{ id: string; has_html: boolean }> {
  const msgs = conv.messages ?? [];
  if (msgs.length === 0) return [];
  const chosen: Array<{ id: string; has_html: boolean }> = [];
  const seen = new Set<string>();
  const push = (m: { id: string; has_html: boolean }) => {
    if (!seen.has(m.id) && chosen.length < MAX_HTML_MESSAGES_PER_CONVERSATION) {
      seen.add(m.id);
      chosen.push(m);
    }
  };
  push(msgs[0]!);
  for (const msg of msgs) {
    if (!msg.is_read) push(msg);
  }
  return chosen;
}

function selectAdditionalConversationHTMLMessageIDs(
  conv: MailConversation,
  alreadySelected: ReadonlyArray<{ id: string; has_html: boolean }>,
): string[] {
  const htmlAlready = alreadySelected.filter((m) => m.has_html).length;
  const remainingBudget = MAX_HTML_MESSAGES_PER_CONVERSATION - htmlAlready;
  if (remainingBudget <= 0) return [];
  const seen = new Set(alreadySelected.map((m) => m.id));
  const extra: string[] = [];
  for (const msg of conv.messages ?? []) {
    if (!msg.has_html || seen.has(msg.id)) continue;
    if (extra.length === 0 || !msg.is_read) {
      seen.add(msg.id);
      extra.push(msg.id);
      if (extra.length >= remainingBudget) break;
    }
  }
  return extra;
}

async function fetchAndCacheSafeHTML(params: {
  readonly userID: string;
  readonly messageID: string;
  readonly queryClient: QueryClient;
  readonly supportsInlineCid: boolean;
  readonly signal: AbortSignal;
  readonly runRequest?: <T>(fn: (s: AbortSignal) => Promise<T>) => Promise<T>;
  readonly commit?: (key: readonly unknown[], doc: MailMessageHTML, response?: Response) => boolean;
}): Promise<void> {
  const { userID, messageID, queryClient, supportsInlineCid, signal, runRequest, commit } = params;
  const key = mailMessageHTMLQueryKey(userID, messageID, false);
  if (hasFreshCachedQuery(queryClient, key)) return;

  const exec =
    runRequest ??
    ((fn: (s: AbortSignal) => Promise<{ doc: MailMessageHTML; response: Response } | null>) =>
      fn(signal));
  const result = await exec(async (reqSignal) => {
    const res = await apiClient.GET('/api/v1/mail/messages/{id}/html', {
      signal: reqSignal,
      headers: BACKGROUND_HEADERS,
      params: {
        path: { id: messageID },
        query: supportsInlineCid
          ? { load_remote: false, inline_cid: true }
          : { load_remote: false },
      },
    });
    if (res.response.status === 404) return null;
    const data = requireData(res);
    return { doc: data, response: res.response };
  });
  if (!result) return;
  throwIfAborted(signal);

  const hydrated = await resolveRemainingInlineImages(result.doc, signal);
  throwIfAborted(signal);
  if (commit) {
    commit(key, hydrated, result.response);
  } else {
    queryClient.setQueryData(key, hydrated);
    recordQuerySeq(result.response, { client: queryClient, queryKey: key, signal });
  }
}

export function createMailWarmupTasks(): WarmupTask[] {
  return [
    {
      id: 'mail:bootstrap',
      app: 'mail',
      kind: 'metadata',
      order: 0,
      async run(ctx: WarmupTaskContext) {
        const { userID, queryClient, signal } = ctx;
        const accountsKey = mailAccountsQueryKey(userID);
        let accounts = queryClient.getQueryData<MailAccount[]>(accountsKey);
        if (!hasFreshCachedQuery(queryClient, accountsKey) || !accounts) {
          let maxSeq: bigint | undefined;
          accounts = await ctx.runRequest(async (reqSignal) => {
            let after: string | undefined;
            const items: MailAccount[] = [];
            do {
              throwIfAborted(reqSignal);
              const res = await apiClient.GET('/api/v1/mail/accounts', {
                signal: reqSignal,
                params: { query: { after } },
              });
              const page = requireData(res);
              const seq = parseLatestSeq(res.response.headers.get('X-Outpost-Latest-Seq'));
              if (seq !== undefined && (maxSeq === undefined || seq > maxSeq)) maxSeq = seq;
              items.push(...(page.items ?? []));
              after = page.next_cursor ?? undefined;
            } while (after);
            return items;
          });
          throwIfAborted(signal);
          ctx.commitQueryData('mail', accountsKey, accounts, { responseSeq: maxSeq });
        }

        if (!accounts || accounts.length === 0) return;

        // Folders list
        const foldersKey = mailFoldersQueryKey(userID);
        let folders = queryClient.getQueryData<MailFolder[]>(foldersKey);
        if (!hasFreshCachedQuery(queryClient, foldersKey) || !folders) {
          const fetched = await ctx.runRequest(async (reqSignal) => {
            const res = await apiClient.GET('/api/v1/mail/folders', { signal: reqSignal });
            return { items: requireData(res).items ?? [], response: res.response };
          });
          throwIfAborted(signal);
          folders = fetched.items;
          ctx.commitQueryData('mail', foldersKey, folders, { response: fetched.response });
        }

        // Visible Mail Views list
        const viewsKey = mailViewsListQueryKey(userID);
        let mailViews = queryClient.getQueryData<MailViewResource[]>(viewsKey);
        if (!hasFreshCachedQuery(queryClient, viewsKey) || !mailViews) {
          const fetched = await ctx.runRequest(async (reqSignal) => {
            const res = await apiClient.GET('/api/v1/mail/views', { signal: reqSignal });
            return { items: requireData(res).items ?? [], response: res.response };
          });
          throwIfAborted(signal);
          mailViews = fetched.items;
          ctx.commitQueryData('mail', viewsKey, mailViews, { response: fetched.response });
        }

        // VIPs list
        const vipsKey = mailVIPsQueryKey(userID);
        if (!hasFreshCachedQuery(queryClient, vipsKey)) {
          const fetched = await ctx.runRequest(async (reqSignal) => {
            const res = await apiClient.GET('/api/v1/mail/vips', { signal: reqSignal });
            return { data: requireData(res), response: res.response };
          });
          throwIfAborted(signal);
          ctx.commitQueryData('mail', vipsKey, fetched.data, { response: fetched.response });
        }

        const grouping = ctx.getPreferences()?.mail_conversation_grouping ?? true;
        let order = 10;

        // 1. Primary unified views (All Inboxes first, then Starred & Sent when multi-account)
        const unifiedTargets: Array<'all_inboxes' | 'flagged' | 'sent'> =
          accounts.length > 1 ? ['all_inboxes', 'flagged', 'sent'] : ['all_inboxes'];
        for (const unifiedView of unifiedTargets) {
          const taskOrder = order++;
          ctx.enqueue({
            id: `mail:unified:${unifiedView}:${grouping ? 'conv' : 'msg'}`,
            app: 'mail',
            kind: 'metadata',
            order: taskOrder,
            async run(subCtx) {
              await warmStandardMailListPage(subCtx, { view: unifiedView, grouping });
            },
          });
        }

        // 2. All visible Mail Views page 1
        for (const view of mailViews) {
          if (view.hidden) continue;
          const taskOrder = order++;
          const viewID = view.id;
          ctx.enqueue({
            id: `mail:view:${viewID}:${grouping ? 'conv' : 'msg'}`,
            app: 'mail',
            kind: 'metadata',
            order: taskOrder,
            async run(subCtx) {
              await warmMailViewPage(subCtx, viewID, grouping);
            },
          });
        }

        // 3. Primary role folders page 1 (inbox, sent, archive) across accounts
        const seenFolderIDs = new Set<string>();
        for (const role of PRIMARY_FOLDER_ROLES) {
          for (const folder of folders) {
            if (folder.role !== role || !folder.selectable || seenFolderIDs.has(folder.id))
              continue;
            seenFolderIDs.add(folder.id);
            const taskOrder = order++;
            const folderID = folder.id;
            ctx.enqueue({
              id: `mail:folder:${folderID}:${grouping ? 'conv' : 'msg'}`,
              app: 'mail',
              kind: 'metadata',
              order: taskOrder,
              async run(subCtx) {
                await warmStandardMailListPage(subCtx, { folderID, grouping });
              },
            });
          }
        }

        // 4. Body prewarm planner: runs after metadata phase, skipped on saveData/2g/slow-2g.
        ctx.enqueue({
          id: 'mail:bodies-plan',
          app: 'mail',
          kind: 'body',
          order: 0,
          async run(planCtx) {
            const candidates = collectTopMailCandidates(
              planCtx.queryClient,
              planCtx.userID,
              grouping,
              MAIL_PREWARM_CONVERSATIONS_LIMIT,
            );
            const supportsInlineCid = planCtx.hasCapability(MAIL_HTML_INLINE_CID_CAPABILITY);
            candidates.forEach((candidate, idx) => {
              planCtx.enqueue({
                id: `mail:body:${grouping ? 'conv' : 'msg'}:${candidate.id}`,
                app: 'mail',
                kind: 'body',
                order: idx + 1,
                async run(bodyCtx) {
                  if (grouping) {
                    await warmConversationAndHTML(bodyCtx, candidate.id, false, supportsInlineCid);
                  } else {
                    await warmMessageAndHTML(bodyCtx, candidate.id, supportsInlineCid);
                  }
                },
              });
            });
          },
        });
      },
    },
  ];
}

async function warmMailViewPage(
  ctx: WarmupTaskContext,
  viewID: string,
  grouping: boolean,
): Promise<void> {
  const { userID, queryClient, signal } = ctx;
  const queryKey = grouping
    ? mailViewConversationsQueryKey(userID, viewID)
    : mailViewMessagesQueryKey(userID, viewID);
  if (hasFreshCachedQuery(queryClient, queryKey)) return;

  if (grouping) {
    const fetched = await ctx.runRequest(async (reqSignal) => {
      const res = await apiClient.GET('/api/v1/mail/views/{id}/conversations', {
        signal: reqSignal,
        params: { path: { id: viewID }, query: { limit: MAIL_LIST_PAGE_LIMIT } },
      });
      return { page: requireData(res), response: res.response };
    });
    throwIfAborted(signal);
    const infinite: InfiniteData<MailConversationPage, string | undefined> = {
      pages: [fetched.page],
      pageParams: [undefined],
    };
    if (ctx.commitQueryData('mail', queryKey, infinite, { response: fetched.response })) {
      await storeMailSummaryRecords(
        ctx.getStore(),
        (fetched.page.items ?? []).map((item) => ({
          app: 'mail',
          entityType: 'mail_conversation',
          id: item.id,
          tier: 'core_metadata',
          data: item,
          searchText: conversationSearchText(item),
        })),
      );
    }
  } else {
    const fetched = await ctx.runRequest(async (reqSignal) => {
      const res = await apiClient.GET('/api/v1/mail/views/{id}/messages', {
        signal: reqSignal,
        params: { path: { id: viewID }, query: { limit: MAIL_LIST_PAGE_LIMIT } },
      });
      return { page: requireData(res), response: res.response };
    });
    throwIfAborted(signal);
    const infinite: InfiniteData<MailMessagePage, string | undefined> = {
      pages: [fetched.page],
      pageParams: [undefined],
    };
    if (ctx.commitQueryData('mail', queryKey, infinite, { response: fetched.response })) {
      await storeMailSummaryRecords(
        ctx.getStore(),
        (fetched.page.items ?? []).map((item) => ({
          app: 'mail',
          entityType: 'mail_message',
          id: item.id,
          tier: 'core_metadata',
          data: item,
          searchText: messageSearchText(item),
        })),
      );
    }
  }
}

async function warmStandardMailListPage(
  ctx: WarmupTaskContext,
  opts: {
    readonly folderID?: string;
    readonly view?: 'all_inboxes' | 'flagged' | 'sent';
    readonly grouping: boolean;
  },
): Promise<void> {
  const { userID, queryClient, signal } = ctx;
  const folderID = opts.folderID ?? '';
  const view = folderID ? '' : (opts.view ?? 'all_inboxes');
  const queryKey = opts.grouping
    ? mailConversationsQueryKey(userID, folderID, view)
    : mailMessagesQueryKey(userID, folderID, view);
  if (hasFreshCachedQuery(queryClient, queryKey)) return;

  if (opts.grouping) {
    const fetched = await ctx.runRequest(async (reqSignal) => {
      const res = await apiClient.GET('/api/v1/mail/conversations', {
        signal: reqSignal,
        params: {
          query: {
            folder_id: folderID || undefined,
            view: folderID ? undefined : (opts.view ?? 'all_inboxes'),
            limit: MAIL_LIST_PAGE_LIMIT,
          },
        },
      });
      return { page: requireData(res), response: res.response };
    });
    throwIfAborted(signal);
    const infinite: InfiniteData<MailConversationPage, string | undefined> = {
      pages: [fetched.page],
      pageParams: [undefined],
    };
    if (ctx.commitQueryData('mail', queryKey, infinite, { response: fetched.response })) {
      await storeMailSummaryRecords(
        ctx.getStore(),
        (fetched.page.items ?? []).map((item) => ({
          app: 'mail',
          entityType: 'mail_conversation',
          id: item.id,
          tier: 'core_metadata',
          data: item,
          searchText: conversationSearchText(item),
        })),
      );
    }
  } else {
    const fetched = await ctx.runRequest(async (reqSignal) => {
      const res = await apiClient.GET('/api/v1/mail/messages', {
        signal: reqSignal,
        params: {
          query: {
            folder_id: folderID || undefined,
            view: folderID ? undefined : (opts.view ?? 'all_inboxes'),
            limit: MAIL_LIST_PAGE_LIMIT,
          },
        },
      });
      return { page: requireData(res), response: res.response };
    });
    throwIfAborted(signal);
    const infinite: InfiniteData<MailMessagePage, string | undefined> = {
      pages: [fetched.page],
      pageParams: [undefined],
    };
    if (ctx.commitQueryData('mail', queryKey, infinite, { response: fetched.response })) {
      await storeMailSummaryRecords(
        ctx.getStore(),
        (fetched.page.items ?? []).map((item) => ({
          app: 'mail',
          entityType: 'mail_message',
          id: item.id,
          tier: 'core_metadata',
          data: item,
          searchText: messageSearchText(item),
        })),
      );
    }
  }
}

async function warmConversationAndHTML(
  ctx: WarmupTaskContext,
  threadID: string,
  includeTrash: boolean,
  supportsInlineCid: boolean,
): Promise<void> {
  const { userID, queryClient, signal } = ctx;
  const convKey = mailConversationDetailQueryKey(userID, threadID, includeTrash);
  let conv = queryClient.getQueryData<MailConversation>(convKey);
  if (!hasFreshCachedQuery(queryClient, convKey) || !conv) {
    const fetched = await ctx.runRequest(async (reqSignal) => {
      const res = await apiClient.GET('/api/v1/mail/conversations/{id}', {
        signal: reqSignal,
        params: { path: { id: threadID }, query: { include_trash: includeTrash || undefined } },
      });
      return { data: requireData(res), response: res.response };
    });
    throwIfAborted(signal);
    conv = fetched.data;
    if (ctx.commitQueryData('mail', convKey, conv, { response: fetched.response })) {
      const store = ctx.getStore();
      if (store && !store.isDisabled()) {
        const searchParts = [
          conv.subject,
          ...(conv.messages ?? []).flatMap((m) => [m.from?.name, m.from?.address, m.snippet]),
        ].filter(Boolean);
        await store
          .putRecord(
            {
              app: 'mail',
              entityType: 'mail_conversation',
              id: conv.id,
              tier: 'detail',
              data: conv,
              searchText: searchParts.join(' '),
            },
            store.getGeneration(),
          )
          .catch(() => undefined);
      }
    }
  }

  const initialOpen = selectConversationInitialOpenMessages(conv);
  for (const msg of initialOpen) {
    throwIfAborted(signal);
    if (!ctx.isBodyPrewarmAllowed()) break;
    await warmMessageAndHTML(ctx, msg.id, supportsInlineCid);
  }
  for (const extraHtmlID of selectAdditionalConversationHTMLMessageIDs(conv, initialOpen)) {
    throwIfAborted(signal);
    if (!ctx.isBodyPrewarmAllowed()) break;
    await fetchAndCacheSafeHTML({
      userID,
      messageID: extraHtmlID,
      queryClient,
      supportsInlineCid,
      signal,
      runRequest: (fn) => ctx.runRequest(fn),
      commit: (key, doc, response) => ctx.commitQueryData('mail', key, doc, { response }),
    });
  }
}

async function warmMessageAndHTML(
  ctx: WarmupTaskContext,
  messageID: string,
  supportsInlineCid: boolean,
): Promise<void> {
  const { userID, queryClient, signal } = ctx;
  const msgKey = mailMessageDetailQueryKey(userID, messageID);
  let msg = queryClient.getQueryData<MailMessageDetail>(msgKey);
  if (!hasFreshCachedQuery(queryClient, msgKey) || !msg) {
    const fetched = await ctx.runRequest(async (reqSignal) => {
      const res = await apiClient.GET('/api/v1/mail/messages/{id}', {
        signal: reqSignal,
        headers: BACKGROUND_HEADERS,
        params: { path: { id: messageID } },
      });
      return { data: requireData(res), response: res.response };
    });
    throwIfAborted(signal);
    msg = fetched.data;
    // Skip caching headers-only (>90-day) messages so an interactive open still triggers on-demand IMAP download.
    if (msg.body_fetched === false) return;
    if (ctx.commitQueryData('mail', msgKey, msg, { response: fetched.response })) {
      const store = ctx.getStore();
      if (store && !store.isDisabled()) {
        await store
          .putRecord(
            {
              app: 'mail',
              entityType: 'mail_message',
              id: msg.id,
              tier: 'detail',
              data: msg,
              searchText: [
                msg.subject,
                msg.from?.name,
                msg.from?.address,
                msg.text_body?.slice(0, 500),
              ]
                .filter(Boolean)
                .join(' '),
            },
            store.getGeneration(),
          )
          .catch(() => undefined);
      }
    }
  }

  if (msg.has_html && ctx.isBodyPrewarmAllowed()) {
    await fetchAndCacheSafeHTML({
      userID,
      messageID: msg.id,
      queryClient,
      supportsInlineCid,
      signal,
      runRequest: (fn) => ctx.runRequest(fn),
      commit: (key, doc, response) => ctx.commitQueryData('mail', key, doc, { response }),
    });
  }
}

export interface AdjacentMailPrefetchOptions {
  readonly userID: string;
  readonly queryClient: QueryClient;
  readonly visibleRowIDs: readonly string[];
  readonly selectedID: string | null;
  readonly includeTrash: boolean;
  readonly supportsInlineCid: boolean;
  readonly signal: AbortSignal;
  readonly isBodyPrewarmAllowed?: () => boolean;
}

/**
 * Prefetches the immediate next (`j`) and previous (`k`) neighbor rows around
 * `selectedID` (conversation JSON or message detail + `load_remote=false` safe
 * HTML) so stepping through Mail with `j`/`k` or arrow keys opens instantaneously.
 * Shares the active warm-up scheduler's 2-request concurrency gate when running
 * in the leader tab so background traffic never exceeds the 2-request cap.
 */
export async function prefetchAdjacentMailRows(
  options: AdjacentMailPrefetchOptions,
): Promise<void> {
  const {
    userID,
    queryClient,
    visibleRowIDs,
    selectedID,
    includeTrash,
    supportsInlineCid,
    signal,
    isBodyPrewarmAllowed = () => !isConstrainedNetwork(),
  } = options;
  if (!selectedID || signal.aborted) return;
  const idx = visibleRowIDs.indexOf(selectedID);
  if (idx < 0) return;

  const neighbors: string[] = [];
  for (const offset of [1, -1]) {
    const candidate = visibleRowIDs[idx + offset];
    if (candidate && !candidate.startsWith('drf_') && !neighbors.includes(candidate)) {
      neighbors.push(candidate);
    }
  }
  if (neighbors.length === 0) return;

  const runRequest = <T>(fn: (s: AbortSignal) => Promise<T>): Promise<T> => {
    const gate = getWarmupRequestGate(userID);
    return gate ? gate(signal, fn) : fn(signal);
  };

  for (const rowID of neighbors) {
    if (signal.aborted) return;
    try {
      if (rowID.startsWith('thr_')) {
        const convKey = mailConversationDetailQueryKey(userID, rowID, includeTrash);
        let conv = queryClient.getQueryData<MailConversation>(convKey);
        if (!hasFreshCachedQuery(queryClient, convKey) || !conv) {
          const fetched = await runRequest(async (reqSignal) => {
            const res = await apiClient.GET('/api/v1/mail/conversations/{id}', {
              signal: reqSignal,
              params: { path: { id: rowID }, query: { include_trash: includeTrash || undefined } },
            });
            return { data: requireData(res), response: res.response };
          });
          if (signal.aborted) return;
          conv = fetched.data;
          queryClient.setQueryData(convKey, conv);
          recordQuerySeq(fetched.response, { client: queryClient, queryKey: convKey, signal });
        }
        if (!signal.aborted && isBodyPrewarmAllowed()) {
          const initialOpen = selectConversationInitialOpenMessages(conv);
          for (const openMsg of initialOpen) {
            if (signal.aborted) return;
            const msgKey = mailMessageDetailQueryKey(userID, openMsg.id);
            let msg = queryClient.getQueryData<MailMessageDetail>(msgKey);
            if (!hasFreshCachedQuery(queryClient, msgKey) || !msg) {
              const fetched = await runRequest(async (reqSignal) => {
                const res = await apiClient.GET('/api/v1/mail/messages/{id}', {
                  signal: reqSignal,
                  headers: BACKGROUND_HEADERS,
                  params: { path: { id: openMsg.id } },
                });
                return { data: requireData(res), response: res.response };
              });
              if (signal.aborted) return;
              msg = fetched.data;
              if (msg.body_fetched === false) continue;
              queryClient.setQueryData(msgKey, msg);
              recordQuerySeq(fetched.response, { client: queryClient, queryKey: msgKey, signal });
            }
            if (msg.body_fetched === false) continue;
            if (!signal.aborted && (openMsg.has_html || msg.has_html)) {
              await fetchAndCacheSafeHTML({
                userID,
                messageID: openMsg.id,
                queryClient,
                supportsInlineCid,
                signal,
                runRequest,
              });
            }
          }
          for (const extraHtmlID of selectAdditionalConversationHTMLMessageIDs(conv, initialOpen)) {
            if (signal.aborted) return;
            await fetchAndCacheSafeHTML({
              userID,
              messageID: extraHtmlID,
              queryClient,
              supportsInlineCid,
              signal,
              runRequest,
            });
          }
        }
      } else {
        const msgKey = mailMessageDetailQueryKey(userID, rowID);
        let msg = queryClient.getQueryData<MailMessageDetail>(msgKey);
        if (!hasFreshCachedQuery(queryClient, msgKey) || !msg) {
          const fetched = await runRequest(async (reqSignal) => {
            const res = await apiClient.GET('/api/v1/mail/messages/{id}', {
              signal: reqSignal,
              headers: BACKGROUND_HEADERS,
              params: { path: { id: rowID } },
            });
            return { data: requireData(res), response: res.response };
          });
          if (signal.aborted) return;
          msg = fetched.data;
          if (msg.body_fetched === false) continue;
          queryClient.setQueryData(msgKey, msg);
          recordQuerySeq(fetched.response, { client: queryClient, queryKey: msgKey, signal });
        }
        if (msg.body_fetched === false) continue;
        if (!signal.aborted && msg.has_html && isBodyPrewarmAllowed()) {
          await fetchAndCacheSafeHTML({
            userID,
            messageID: msg.id,
            queryClient,
            supportsInlineCid,
            signal,
            runRequest,
          });
        }
      }
    } catch (error) {
      if (signal.aborted || isAbortError(error)) return;
    }
  }
}
