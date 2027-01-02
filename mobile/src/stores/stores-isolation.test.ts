/** @jest-environment node */
import type { components } from '@outpost/api-client';

import type { CapabilitySource } from '../auth/capabilities';
import type { CalendarEventDocument } from '../calendar-primitives/types';
import type { ContactDetail } from '../contacts';
import type { AppPreferencesSnapshot } from '../core/runtime/app-stores';
import type { DriveItem, DriveListing } from '../drive';
import type { MailConversation, MailMessageDetail } from '../mail/domain';
import { DEFAULT_BLOCKED_CSP } from '../mail/html-pipeline';
import type { NoteFolderList, ScratchpadDocument } from '../notes';
import { listRecentOpenedItems, recordRecentOpenedItem } from '../storage/recent-activity';
import type { TaskResource } from '../tasks/types';
import * as reconcileCoordinator from './core/reconcile-coordinator';
import type { DriveLiveUpsertHook, DriveTombstoneHook } from './core';
import {
  createDeferred,
  createStoreCoreTestContext,
  flushMicrotasks,
  type StoreCoreTestContext,
} from './core/test-harness';
import {
  createCalendarReadThroughStore,
  createContactsReadThroughStore,
  createMailReadThroughStore,
  createMobileAppStores,
  createNotesReadThroughStore,
  type CreateMobileAppStoresOptions,
} from './index';

type NoteDocument = components['schemas']['NoteDocument'];
type NoteBatchItem = components['schemas']['NoteBatchItem'];

function makeNoteDocument(
  overrides: Partial<NoteDocument> & { readonly id: string },
): NoteDocument {
  const title = overrides.title ?? `Note ${overrides.id}`;
  const name = overrides.name ?? `${title}.md`;
  const content = overrides.content ?? `# ${title}\nBody for ${overrides.id}`;
  return {
    id: overrides.id,
    title,
    name,
    path: overrides.path ?? `Notes/${name}`,
    rel_path: overrides.rel_path ?? name,
    parent_id: overrides.parent_id ?? 'fld_notes',
    note_folder_id: overrides.note_folder_id ?? 'fld_notes',
    in_note_folder: overrides.in_note_folder ?? true,
    content,
    size_bytes: overrides.size_bytes ?? Buffer.byteLength(content, 'utf8'),
    etag: overrides.etag ?? `"etag_${overrides.id}_v1"`,
    modified_at: overrides.modified_at ?? '2026-12-20T10:00:00.000Z',
  };
}

function makeNoteBatchItem(
  overrides: Partial<NoteBatchItem> & { readonly id: string },
): NoteBatchItem {
  const title = overrides.title ?? `Note ${overrides.id}`;
  const name = overrides.name ?? `${title}.md`;
  const content = overrides.content ?? `# ${title}\nBatch body for ${overrides.id}`;
  return {
    id: overrides.id,
    title,
    name,
    path: overrides.path ?? `Notes/${name}`,
    rel_path: overrides.rel_path ?? name,
    parent_id: overrides.parent_id ?? 'fld_notes',
    note_folder_id: overrides.note_folder_id ?? 'fld_notes',
    in_note_folder: overrides.in_note_folder ?? true,
    pinned: overrides.pinned ?? false,
    tags: overrides.tags ?? [],
    headings: overrides.headings ?? [],
    content,
    size_bytes: overrides.size_bytes ?? Buffer.byteLength(content, 'utf8'),
    etag: overrides.etag ?? `"etag_${overrides.id}_batch_v1"`,
    modified_at: overrides.modified_at ?? '2026-12-20T10:00:00.000Z',
  };
}

function makeNoteFolderList(folderName: string, folderId = 'fld_notes'): NoteFolderList {
  return {
    items: [
      {
        id: folderId,
        name: folderName,
        path: folderName,
      },
    ],
    note_counts: [{ folder_id: folderId, count: 1 }],
    pinned_count: 0,
  };
}

function makeAbortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function createAbortableGateResponse(
  gate: Promise<Response>,
  signal?: AbortSignal | null,
): Promise<Response> {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError());
  }
  if (!signal) {
    return gate;
  }
  return new Promise<Response>((resolve, reject) => {
    const onAbort = () => {
      reject(makeAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    gate.then(
      (res) => {
        signal.removeEventListener('abort', onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

function makeDriveItem(overrides: Partial<DriveItem> & { readonly id: string }): DriveItem {
  const kind = overrides.kind ?? 'file';
  const name =
    overrides.name ?? (kind === 'folder' ? `Folder ${overrides.id}` : `${overrides.id}.txt`);
  return {
    id: overrides.id,
    kind,
    name,
    path: overrides.path ?? name,
    hidden: overrides.hidden ?? false,
    starred: overrides.starred ?? false,
    size_bytes: overrides.size_bytes ?? (kind === 'folder' ? 0 : 128),
    modified_at: overrides.modified_at ?? '2026-12-20T10:00:00.000Z',
    ...(overrides.parent_id !== undefined ? { parent_id: overrides.parent_id } : {}),
    ...(overrides.mime_type !== undefined ? { mime_type: overrides.mime_type } : {}),
    ...(overrides.write_etag !== undefined ? { write_etag: overrides.write_etag } : {}),
    ...(overrides.tags !== undefined ? { tags: overrides.tags } : {}),
    ...(overrides.explicit_tags !== undefined ? { explicit_tags: overrides.explicit_tags } : {}),
  };
}

function makeDriveListing(
  items: readonly DriveItem[],
  extra?: Partial<DriveListing>,
): DriveListing {
  return {
    items: [...items],
    breadcrumbs: extra?.breadcrumbs ?? [],
    has_more: extra?.has_more ?? false,
    next_cursor: extra?.next_cursor ?? null,
    ...(extra?.folder_layout !== undefined ? { folder_layout: extra.folder_layout } : {}),
  };
}

function makeTask(overrides: Partial<TaskResource> & { readonly id: string }): TaskResource {
  const num = overrides.task_number ?? 1;
  const defaultRef = num < 10 ? `T-0${num}` : `T-${num}`;
  return {
    task_number: num,
    ref: defaultRef,
    column_id: 'col_inbox',
    title: `Task ${overrides.id}`,
    description: '',
    priority: 'none',
    position: 'a0',
    has_recurrence: false,
    is_blocked: false,
    created_at: '2026-12-20T10:00:00.000Z',
    updated_at: '2026-12-20T10:00:00.000Z',
    version: 1,
    etag: `etag_${overrides.id}_v${overrides.version ?? 1}`,
    ...overrides,
  };
}

function makeCalendarEventDoc(
  overrides: Partial<CalendarEventDocument> & { readonly id: string },
): CalendarEventDocument {
  return {
    calendar_id: 'cal_work',
    summary: `Event ${overrides.id}`,
    start: '2026-12-20T15:00:00Z',
    end: '2026-12-20T16:00:00Z',
    wall_start: '2026-12-20T15:00:00',
    wall_end: '2026-12-20T16:00:00',
    timezone: 'UTC',
    availability: 'busy',
    editable_start: true,
    recurring: false,
    etag: `etag_${overrides.id}_v1`,
    icalendar: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR',
    alarm_offsets: null,
    other_alarms: 0,
    attendees: null,
    can_counter: false,
    ...overrides,
  };
}

function makeContactDetail(
  overrides: Partial<ContactDetail> & { readonly id: string; readonly address_book_id: string },
): ContactDetail {
  return {
    display_name: `Contact ${overrides.id}`,
    first_name: 'Ada',
    last_name: 'Lovelace',
    organization: 'Analytical Engine',
    email: `${overrides.id}@example.test`,
    phone: '+1 (415) 555-0192',
    etag: `etag_${overrides.id}_v1`,
    details: [
      { kind: 'EMAIL', line: 1, label: 'Work', value: `${overrides.id}@example.test` },
      { kind: 'TEL', line: 2, label: 'Mobile', value: '+1 (415) 555-0192' },
    ],
    ...overrides,
  };
}

function makeMailMessageDetail(
  overrides: Partial<MailMessageDetail> & { readonly id: string },
): MailMessageDetail {
  return {
    thread_id: overrides.thread_id ?? `thr_${overrides.id}`,
    account_id: overrides.account_id ?? 'acc_1',
    folder_id: overrides.folder_id ?? 'fld_inbox',
    subject: overrides.subject ?? `Subject ${overrides.id}`,
    snippet: overrides.snippet ?? `Snippet for ${overrides.id}`,
    text_body: overrides.text_body ?? `Body for ${overrides.id}`,
    received_at: overrides.received_at ?? '2026-12-23T10:00:00.000Z',
    is_read: overrides.is_read ?? false,
    is_flagged: overrides.is_flagged ?? false,
    has_html: overrides.has_html ?? true,
    has_attachments: overrides.has_attachments ?? false,
    from: overrides.from ?? { name: 'Alice', address: 'alice@example.test' },
    ...overrides,
  } as unknown as MailMessageDetail;
}

function makeMailConversation(
  overrides: Partial<MailConversation> & { readonly id: string },
): MailConversation {
  const messageId = `msg_${overrides.id}`;
  return {
    account_id: overrides.account_id ?? 'acc_1',
    subject: overrides.subject ?? `Conversation ${overrides.id}`,
    drafts: overrides.drafts ?? [],
    messages: overrides.messages ?? [
      {
        id: messageId,
        thread_id: overrides.id,
        account_id: overrides.account_id ?? 'acc_1',
        folder_id: 'fld_inbox',
        subject: overrides.subject ?? `Conversation ${overrides.id}`,
        snippet: `Snippet ${overrides.id}`,
        received_at: '2026-12-23T10:00:00.000Z',
        is_read: false,
        is_flagged: false,
        has_html: true,
        has_attachments: false,
      },
    ],
    ...overrides,
  } as unknown as MailConversation;
}

function makeSafeBlockedHtmlDoc(messageId: string, bodyText: string) {
  return {
    messageId,
    html: `<!DOCTYPE html><html><body><p>${bodyText}</p></body></html>`,
    securityPolicy: {
      mode: 'blocked' as const,
      csp: DEFAULT_BLOCKED_CSP,
    },
    remoteImagesLoaded: false as const,
    remoteImageCount: 0,
    senderAddress: 'alice@example.test',
    senderAlwaysLoads: false,
  };
}

async function createScopedBundle(options: {
  readonly instanceUrl: string;
  readonly familyId: string;
  readonly userId: string;
  readonly fetchImpl?: typeof fetch;
  readonly capabilities?: CapabilitySource;
  readonly preferences?: Partial<AppPreferencesSnapshot>;
  readonly storeOptions?: CreateMobileAppStoresOptions;
}) {
  const env: StoreCoreTestContext = await createStoreCoreTestContext({
    scope: {
      instanceUrl: options.instanceUrl,
      familyId: options.familyId,
      userId: options.userId,
    },
    fetchImpl: options.fetchImpl,
    capabilities: options.capabilities,
    preferences: options.preferences,
  });
  const stores = createMobileAppStores(env.ctx, options.storeOptions);
  return { env, stores };
}

describe('createMobileAppStores ADR-0036 multi-(Instance, User) isolation (#1695)', () => {
  it('isolates write queues and teardown lifecycles across two (Instance, User) store bundles', async () => {
    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
    });

    const holdATx = createDeferred<void>();
    const enteredATx = createDeferred<void>();

    try {
      // Hold an active SQLite transaction open on bundle A so subsequent bundle A writes queue behind it.
      const blockingATx = bundleA.env.cache.withTransaction(async () => {
        enteredATx.resolve();
        await holdATx.promise;
      });
      await enteredATx.promise;

      // Queue a write on bundle A (blocked behind bundle A's active transaction).
      const queuedWriteA = bundleA.stores.tasks.upsertCachedTasks([
        makeTask({ id: 'tsk_iso_1', title: 'Alpha queued write', task_number: 1, ref: 'T-01' }),
      ]);

      // Meanwhile, bundle B writes and reconciles immediately with zero contention on bundle A's queue.
      const writeB = await bundleB.stores.tasks.upsertCachedTasks([
        makeTask({ id: 'tsk_iso_1', title: 'Beta independent write', task_number: 1, ref: 'T-01' }),
      ]);
      expect(writeB.ok).toBe(true);
      expect((await bundleB.stores.tasks.readTask('tsk_iso_1'))?.title).toBe(
        'Beta independent write',
      );

      // Trigger session teardown on bundle A: cancels/aborts bundle A's queued write without touching bundle B.
      const teardownA = bundleA.env.runSessionTeardown();
      await flushMicrotasks(10);
      holdATx.resolve();
      await blockingATx;
      const writeAResult = await queuedWriteA;
      await teardownA;

      expect(writeAResult.ok).toBe(false);
      expect(writeAResult.stoppedReason).toBe('teardown');

      // Bundle B remains fully live and unaffected by bundle A's teardown.
      const followUpB = await bundleB.stores.tasks.upsertCachedTasks([
        makeTask({ id: 'tsk_iso_2', title: 'Beta post-A-teardown', task_number: 2, ref: 'T-02' }),
      ]);
      expect(followUpB.ok).toBe(true);
      expect((await bundleB.stores.tasks.readTask('tsk_iso_2'))?.title).toBe(
        'Beta post-A-teardown',
      );
      const searchB = await bundleB.stores.search.searchTasks('Beta');
      expect(searchB.map((hit) => hit.taskId).sort()).toEqual(['tsk_iso_1', 'tsk_iso_2']);
    } finally {
      holdATx.resolve();
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });

  it('isolates tombstone fences (sync delete & HTTP 404 ref fences) for identical entity IDs and refs across bundles', async () => {
    const fetchAGate = createDeferred<Response>();
    const fetchBGate = createDeferred<Response>();
    let aFetched = false;
    let bFetched = false;

    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/tasks/tsk_shared')) {
          aFetched = true;
          return fetchAGate.promise;
        }
        if (url.endsWith('/api/v1/tasks/T-404')) {
          return jsonResponse({ code: 'not_found', message: 'Not found' }, 404);
        }
        return jsonResponse({});
      },
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/tasks/tsk_shared')) {
          bFetched = true;
          return fetchBGate.promise;
        }
        if (url.endsWith('/api/v1/tasks/T-404')) {
          return jsonResponse(
            makeTask({ id: 'tsk_404_beta', task_number: 404, ref: 'T-404', title: 'Beta T-404' }),
          );
        }
        return jsonResponse({});
      },
    });

    try {
      // 1. Start concurrent fetches for the EXACT same task ID on both bundles.
      const inFlightA = bundleA.stores.tasks.fetchTask({ idOrRef: 'tsk_shared' });
      const inFlightB = bundleB.stores.tasks.fetchTask({ idOrRef: 'tsk_shared' });
      await flushMicrotasks(10);
      expect(aFetched).toBe(true);
      expect(bFetched).toBe(true);

      // Mark delete tombstone on bundle A ONLY while both fetches are still in flight.
      bundleA.stores.markSyncTombstones([
        {
          pillar: 'tasks',
          resource_type: 'task',
          resource_id: 'tsk_shared',
          op: 'delete',
        },
      ]);

      const sharedTaskA = makeTask({
        id: 'tsk_shared',
        task_number: 7,
        ref: 'T-07',
        title: 'Stale Alpha Task',
      });
      const sharedTaskB = makeTask({
        id: 'tsk_shared',
        task_number: 7,
        ref: 'T-07',
        title: 'Live Beta Task',
      });
      fetchAGate.resolve(jsonResponse(sharedTaskA));
      fetchBGate.resolve(jsonResponse(sharedTaskB));

      const [resA, resB] = await Promise.all([inFlightA, inFlightB]);
      expect(resA.data.id).toBe('tsk_shared');
      expect(resB.data.id).toBe('tsk_shared');

      // Bundle A fenced its stale fetch (NOT cached), while bundle B cached its copy cleanly!
      expect(await bundleA.stores.tasks.readTask('tsk_shared')).toBeNull();
      expect((await bundleB.stores.tasks.readTask('tsk_shared'))?.title).toBe('Live Beta Task');
      expect(await bundleA.stores.search.searchTasks('Stale Alpha')).toEqual([]);
      expect((await bundleB.stores.search.searchTasks('Live Beta')).map((h) => h.taskId)).toEqual([
        'tsk_shared',
      ]);

      // 2. HTTP 404 ref fence on bundle A ('T-404') must NOT fence bundle B's 'T-404'.
      await expect(bundleA.stores.tasks.fetchTask({ idOrRef: 'T-404' })).rejects.toThrow();
      const beta404 = await bundleB.stores.tasks.fetchTask({ idOrRef: 'T-404' });
      expect(beta404.cacheCommitted).toBe(true);
      expect((await bundleB.stores.tasks.readTask('t-404'))?.title).toBe('Beta T-404');
      expect(await bundleA.stores.tasks.readTask('t-404')).toBeNull();
    } finally {
      fetchAGate.resolve(jsonResponse({}));
      fetchBGate.resolve(jsonResponse({}));
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });

  it('isolates CacheStore rebuild-generation state across two bundles', async () => {
    const fetchAGate = createDeferred<Response>();
    const fetchBGate = createDeferred<Response>();

    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
      fetchImpl: async () => fetchAGate.promise,
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
      fetchImpl: async () => fetchBGate.promise,
    });

    try {
      expect(bundleA.env.cache.getRebuildGeneration()).toBe(0);
      expect(bundleB.env.cache.getRebuildGeneration()).toBe(0);

      // Start fetches on both bundles capturing generation 0 before network I/O.
      const inFlightA = bundleA.stores.tasks.fetchTask({ idOrRef: 'tsk_gen_1' });
      const inFlightB = bundleB.stores.tasks.fetchTask({ idOrRef: 'tsk_gen_1' });
      await flushMicrotasks(10);

      // Rebuild bundle A's cache.db ONLY (incrementing bundle A generation 0 -> 1).
      await bundleA.env.cache.rebuild();
      expect(bundleA.env.cache.getRebuildGeneration()).toBe(1);
      expect(bundleB.env.cache.getRebuildGeneration()).toBe(0);

      fetchAGate.resolve(
        jsonResponse(
          makeTask({ id: 'tsk_gen_1', task_number: 11, ref: 'T-11', title: 'Alpha Pre-Rebuild' }),
        ),
      );
      fetchBGate.resolve(
        jsonResponse(
          makeTask({ id: 'tsk_gen_1', task_number: 11, ref: 'T-11', title: 'Beta Unaffected' }),
        ),
      );

      const [resA, resB] = await Promise.all([inFlightA, inFlightB]);
      expect(resA.cacheCommitted).toBe(false);
      expect(resA.cacheWriteOutcome).toBe('skipped');
      expect(await bundleA.stores.tasks.readTask('tsk_gen_1')).toBeNull();

      expect(resB.cacheCommitted).toBe(true);
      expect(resB.cacheWriteOutcome).toBe('committed');
      expect((await bundleB.stores.tasks.readTask('tsk_gen_1'))?.title).toBe('Beta Unaffected');
    } finally {
      fetchAGate.resolve(jsonResponse({}));
      fetchBGate.resolve(jsonResponse({}));
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });

  it('isolates stores.calendar write queues, teardown, tombstone fences, and CacheStore rebuild generations across two (Instance, User) bundles (#1717)', async () => {
    const fetchAGate = createDeferred<Response>();
    const fetchBGate = createDeferred<Response>();
    const rebuildAGate = createDeferred<Response>();
    const rebuildBGate = createDeferred<Response>();
    let aFetched = false;
    let bFetched = false;

    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/calendar/events/evt_shared')) {
          aFetched = true;
          return fetchAGate.promise;
        }
        if (url.endsWith('/api/v1/calendar/events/evt_404')) {
          return jsonResponse({ code: 'not_found', message: 'Not found' }, 404);
        }
        if (url.endsWith('/api/v1/calendar/events/evt_gen_1')) {
          return rebuildAGate.promise;
        }
        return jsonResponse({});
      },
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/calendar/events/evt_shared')) {
          bFetched = true;
          return fetchBGate.promise;
        }
        if (url.endsWith('/api/v1/calendar/events/evt_404')) {
          return jsonResponse(makeCalendarEventDoc({ id: 'evt_404', summary: 'Beta 404 Event' }));
        }
        if (url.endsWith('/api/v1/calendar/events/evt_gen_1')) {
          return rebuildBGate.promise;
        }
        return jsonResponse({});
      },
    });

    const holdATx = createDeferred<void>();
    const enteredATx = createDeferred<void>();

    try {
      // 1. Tombstone fence isolation (sync delete + HTTP 404) for identical event IDs.
      const inFlightA = bundleA.stores.calendar.fetchEventDetail('evt_shared');
      const inFlightB = bundleB.stores.calendar.fetchEventDetail('evt_shared');
      await flushMicrotasks(10);
      expect(aFetched).toBe(true);
      expect(bFetched).toBe(true);

      bundleA.stores.markSyncTombstones([
        {
          pillar: 'calendar',
          resource_type: 'event',
          resource_id: 'evt_shared',
          op: 'delete',
        },
      ]);

      fetchAGate.resolve(
        jsonResponse(makeCalendarEventDoc({ id: 'evt_shared', summary: 'Stale Alpha Event' })),
      );
      fetchBGate.resolve(
        jsonResponse(makeCalendarEventDoc({ id: 'evt_shared', summary: 'Live Beta Event' })),
      );

      const [resA, resB] = await Promise.all([inFlightA, inFlightB]);
      expect(resA.data.id).toBe('evt_shared');
      expect(resB.data.id).toBe('evt_shared');
      expect(await bundleA.stores.calendar.readEventDetail('evt_shared')).toBeNull();
      expect((await bundleB.stores.calendar.readEventDetail('evt_shared'))?.summary).toBe(
        'Live Beta Event',
      );
      expect(await bundleA.stores.search.searchCalendar('Stale Alpha')).toEqual([]);
      expect(
        (await bundleB.stores.search.searchCalendar('Live Beta')).map((h) => h.eventId),
      ).toEqual(['evt_shared']);

      await expect(bundleA.stores.calendar.fetchEventDetail('evt_404')).rejects.toThrow();
      const beta404 = await bundleB.stores.calendar.fetchEventDetail('evt_404');
      expect(beta404.cacheCommitted).toBe(true);
      expect((await bundleB.stores.calendar.readEventDetail('evt_404'))?.summary).toBe(
        'Beta 404 Event',
      );
      expect(await bundleA.stores.calendar.readEventDetail('evt_404')).toBeNull();

      // 2. Rebuild-generation isolation across bundles.
      const genFetchA = bundleA.stores.calendar.fetchEventDetail('evt_gen_1');
      const genFetchB = bundleB.stores.calendar.fetchEventDetail('evt_gen_1');
      await flushMicrotasks(10);

      await bundleA.env.cache.rebuild();
      expect(bundleA.env.cache.getRebuildGeneration()).toBe(1);
      expect(bundleB.env.cache.getRebuildGeneration()).toBe(0);

      rebuildAGate.resolve(
        jsonResponse(makeCalendarEventDoc({ id: 'evt_gen_1', summary: 'Alpha Pre-Rebuild Event' })),
      );
      rebuildBGate.resolve(
        jsonResponse(makeCalendarEventDoc({ id: 'evt_gen_1', summary: 'Beta Unaffected Event' })),
      );

      const [genResA, genResB] = await Promise.all([genFetchA, genFetchB]);
      expect(genResA.cacheCommitted).toBe(false);
      expect(genResA.cacheWriteOutcome).toBe('skipped');
      expect(await bundleA.stores.calendar.readEventDetail('evt_gen_1')).toBeNull();

      expect(genResB.cacheCommitted).toBe(true);
      expect(genResB.cacheWriteOutcome).toBe('committed');
      expect((await bundleB.stores.calendar.readEventDetail('evt_gen_1'))?.summary).toBe(
        'Beta Unaffected Event',
      );

      // 3. Write queue + teardown isolation for stores.calendar.
      const blockingATx = bundleA.env.cache.withTransaction(async () => {
        enteredATx.resolve();
        await holdATx.promise;
      });
      await enteredATx.promise;

      const queuedCalA = bundleA.stores.calendar.upsertCachedEventDocuments([
        makeCalendarEventDoc({ id: 'evt_iso_q', summary: 'Alpha queued calendar write' }),
      ]);

      const writeCalB = await bundleB.stores.calendar.upsertCachedEventDocuments([
        makeCalendarEventDoc({ id: 'evt_iso_q', summary: 'Beta independent calendar write' }),
      ]);
      expect(writeCalB.ok).toBe(true);
      expect((await bundleB.stores.calendar.readEventDetail('evt_iso_q'))?.summary).toBe(
        'Beta independent calendar write',
      );

      const teardownA = bundleA.env.runSessionTeardown();
      await flushMicrotasks(10);
      holdATx.resolve();
      await blockingATx;
      const calARes = await queuedCalA;
      await teardownA;

      expect(calARes.ok).toBe(false);
      expect(calARes.stoppedReason).toBe('teardown');

      // Bundle B remains fully operational after bundle A teardown.
      const followUpB = await bundleB.stores.calendar.upsertCachedEventDocuments([
        makeCalendarEventDoc({ id: 'evt_iso_post', summary: 'Beta post-A-teardown event' }),
      ]);
      expect(followUpB.ok).toBe(true);
      expect((await bundleB.stores.calendar.readEventDetail('evt_iso_post'))?.summary).toBe(
        'Beta post-A-teardown event',
      );
    } finally {
      holdATx.resolve();
      fetchAGate.resolve(jsonResponse({}));
      fetchBGate.resolve(jsonResponse({}));
      rebuildAGate.resolve(jsonResponse({}));
      rebuildBGate.resolve(jsonResponse({}));
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });

  it('assembles frozen MobileAppStores with concrete required stores.calendar, stores.contacts, stores.drive, stores.notes, and stores.mail wired into Phase 1 sync reconciliation (#1788)', async () => {
    const { env, stores } = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
    });

    try {
      expect(typeof createCalendarReadThroughStore).toBe('function');
      expect(typeof createContactsReadThroughStore).toBe('function');
      expect(typeof createNotesReadThroughStore).toBe('function');
      expect(typeof createMailReadThroughStore).toBe('function');
      expect(Object.isFrozen(stores)).toBe(true);
      expect(Object.isFrozen(stores.calendar)).toBe(true);
      expect(Object.isFrozen(stores.contacts)).toBe(true);
      expect(Object.isFrozen(stores.drive)).toBe(true);
      expect(Object.isFrozen(stores.notes)).toBe(true);
      expect(Object.isFrozen(stores.mail)).toBe(true);
      expect(typeof stores.calendar.readCalendars).toBe('function');
      expect(typeof stores.calendar.reconcileSyncChanges).toBe('function');
      expect(typeof stores.contacts.readAddressBooks).toBe('function');
      expect(typeof stores.contacts.reconcileSyncChanges).toBe('function');
      expect(typeof stores.drive.readItem).toBe('function');
      expect(typeof stores.drive.reconcileSyncChanges).toBe('function');
      expect(typeof stores.notes.readNote).toBe('function');
      expect(typeof stores.notes.reconcileSyncChanges).toBe('function');
      expect(typeof stores.mail.readListPage).toBe('function');
      expect(typeof stores.mail.reconcileSyncChanges).toBe('function');

      await stores.mail.upsertConversations([
        {
          threadId: 'thr_wired_multi',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'WiredMailDeleteTarget',
          latestAt: '2026-12-23T10:05:00.000Z',
          detail: makeMailConversation({
            id: 'thr_wired_multi',
            account_id: 'acc_1',
            subject: 'WiredMailDeleteTarget',
            messages: [
              {
                id: 'msg_wired_del',
                thread_id: 'thr_wired_multi',
                account_id: 'acc_1',
                folder_id: 'fld_inbox',
                subject: 'WiredMailDeleteTarget',
                snippet: 'Delete me',
                received_at: '2026-12-23T10:01:00.000Z',
                is_read: false,
                is_flagged: false,
                has_html: false,
                has_attachments: false,
              },
              {
                id: 'msg_wired_keep',
                thread_id: 'thr_wired_multi',
                account_id: 'acc_1',
                folder_id: 'fld_inbox',
                subject: 'WiredMailDeleteTarget',
                snippet: 'Keep me',
                received_at: '2026-12-23T10:05:00.000Z',
                is_read: false,
                is_flagged: false,
                has_html: false,
                has_attachments: false,
              },
            ] as MailConversation['messages'],
          }),
        },
      ]);
      await stores.mail.upsertMessages([
        {
          messageId: 'msg_wired_del',
          threadId: 'thr_wired_multi',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-23T10:01:00.000Z',
          detail: makeMailMessageDetail({
            id: 'msg_wired_del',
            thread_id: 'thr_wired_multi',
            subject: 'WiredMailDeleteTarget',
          }),
        },
        {
          messageId: 'msg_wired_keep',
          threadId: 'thr_wired_multi',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-23T10:05:00.000Z',
          detail: makeMailMessageDetail({
            id: 'msg_wired_keep',
            thread_id: 'thr_wired_multi',
            subject: 'WiredMailKeepSurvivor',
          }),
        },
      ]);
      await stores.mail.upsertSearchItems([
        {
          messageId: 'msg_wired_del',
          threadId: 'thr_wired_multi',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'WiredMailDeleteTarget',
          senderName: 'Alice',
          senderAddress: 'alice@example.test',
          snippet: 'Delete me',
          date: '2026-12-23T10:01:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
      ]);
      expect(await stores.mail.readCachedMessage('msg_wired_del')).not.toBeNull();
      expect(await stores.search.searchMail('WiredMailDeleteTarget')).toHaveLength(1);

      await stores.calendar.upsertCachedEventDocuments([
        makeCalendarEventDoc({ id: 'evt_wired_del', summary: 'WiredCalendarDeleteTarget' }),
      ]);
      expect(await stores.calendar.readEventDetail('evt_wired_del')).not.toBeNull();
      await stores.contacts.upsertFromDetail(
        makeContactDetail({
          id: 'cnt_wired_del',
          address_book_id: 'ab_1',
          display_name: 'WiredContactDeleteTarget',
        }),
        'etag_cnt_wired_del_v1',
      );
      expect(await stores.contacts.readContact('cnt_wired_del')).not.toBeNull();
      await stores.notes.upsertOfflineNotes([
        {
          noteId: 'nt_wired_del',
          title: 'WiredNoteDeleteTarget',
          name: 'WiredNoteDeleteTarget.md',
          path: 'Notes/WiredNoteDeleteTarget.md',
          relPath: 'WiredNoteDeleteTarget.md',
          parentId: 'fld_notes',
          noteFolderId: 'fld_notes',
          inNoteFolder: true,
          pinned: false,
          tags: [],
          headings: [],
          content: 'Wired note delete body',
          etag: 'etag_nt_wired_del_v1',
          modifiedAt: '2026-12-20T10:00:00.000Z',
        },
        {
          noteId: 'nt_wired_pin',
          title: 'WiredNotePinTarget',
          name: 'WiredNotePinTarget.md',
          path: 'Notes/WiredNotePinTarget.md',
          relPath: 'WiredNotePinTarget.md',
          parentId: 'fld_notes',
          noteFolderId: 'fld_notes',
          inNoteFolder: true,
          pinned: false,
          tags: [],
          headings: [],
          content: 'Wired note pin body',
          etag: 'etag_nt_wired_pin_v1',
          modifiedAt: '2026-12-20T10:00:00.000Z',
        },
      ]);
      expect(await stores.notes.readNote('nt_wired_del')).not.toBeNull();
      expect((await stores.notes.readNote('nt_wired_pin'))?.pinned).toBe(false);

      const res = await stores.reconcileSyncChanges([
        {
          seq: 5,
          pillar: 'mail',
          resource_type: 'mail_message',
          resource_id: 'msg_wired_del',
          op: 'delete',
        },
        {
          seq: 6,
          pillar: 'calendar',
          resource_type: 'event',
          resource_id: 'evt_wired_del',
          op: 'delete',
        },
        {
          seq: 7,
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'cnt_wired_del',
          op: 'delete',
        },
        {
          seq: 8,
          pillar: 'notes',
          resource_type: 'note',
          resource_id: 'nt_wired_del',
          op: 'delete',
        },
        {
          seq: 9,
          pillar: 'notes',
          resource_type: 'note_pin',
          resource_id: 'nt_wired_pin',
          op: 'upsert',
        },
      ]);
      expect(res.ok).toBe(true);
      expect(res.chunksCommitted).toBe(1);
      expect(res.mailEvicted).toBeGreaterThanOrEqual(1);
      expect(res.calendarEvicted).toBeGreaterThanOrEqual(1);
      expect(res.contactsEvicted).toBeGreaterThanOrEqual(1);
      expect(res.notesEvicted).toBeGreaterThanOrEqual(1);
      expect(res.mailAffectedThreadIds).toEqual(['thr_wired_multi']);
      expect(await stores.mail.readCachedMessage('msg_wired_del')).toBeNull();
      expect(await stores.mail.readCachedMessage('msg_wired_keep')).not.toBeNull();
      expect(
        (await stores.mail.readConversation('thr_wired_multi'))?.messages?.map((m) => m.id),
      ).toEqual(['msg_wired_keep']);
      expect(await stores.search.searchMail('WiredMailDeleteTarget')).toEqual([]);
      expect(await stores.calendar.readEventDetail('evt_wired_del')).toBeNull();
      expect(await stores.search.searchCalendar('WiredCalendarDeleteTarget')).toEqual([]);
      expect(await stores.contacts.readContact('cnt_wired_del')).toBeNull();
      expect(await stores.search.searchContacts('WiredContactDeleteTarget')).toEqual([]);
      expect(await stores.notes.readNote('nt_wired_del')).toBeNull();
      expect(await stores.search.searchNotes('Wired note delete body')).toEqual([]);
      expect((await stores.notes.readNote('nt_wired_pin'))?.pinned).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  it('isolates Drive prefetch mutex, tombstone hooks, and cached tree state across two (Instance, User) bundles (#1742)', async () => {
    const alphaMutexEntered = createDeferred<void>();
    const alphaMutexGate = createDeferred<Response>();
    const alphaConcurrentP1Entered = createDeferred<void>();
    const alphaConcurrentP1Gate = createDeferred<Response>();
    const betaConcurrentP1Entered = createDeferred<void>();
    const betaConcurrentP1Gate = createDeferred<Response>();
    let alphaRunNumber = 0;
    let betaRunNumber = 0;

    const sharedItemA = makeDriveItem({
      id: 'drv_shared_prefetch',
      name: 'AlphaShared.txt',
      path: 'AlphaShared.txt',
    });
    const survivingItemA = makeDriveItem({
      id: 'drv_alpha_only',
      name: 'AlphaSurvivor.txt',
      path: 'AlphaSurvivor.txt',
    });
    const sharedItemB1 = makeDriveItem({
      id: 'drv_shared_prefetch',
      name: 'BetaSharedRun1.txt',
      path: 'BetaSharedRun1.txt',
    });
    const sharedItemB2 = makeDriveItem({
      id: 'drv_shared_prefetch',
      name: 'BetaSharedConcurrent.txt',
      path: 'BetaSharedConcurrent.txt',
    });

    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
      capabilities: ['drive', 'drive_recursive_list'],
      fetchImpl: async (input) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        );
        if (
          url.pathname === '/api/v1/drive/items' &&
          url.searchParams.get('recursive') === 'true'
        ) {
          const cursor = url.searchParams.get('cursor');
          if (cursor === 'p2') {
            return jsonResponse(makeDriveListing([sharedItemA, survivingItemA]), 200, {
              'X-Outpost-Latest-Seq': '12',
            });
          }
          alphaRunNumber += 1;
          if (alphaRunNumber === 1) {
            alphaMutexEntered.resolve();
            return alphaMutexGate.promise;
          }
          alphaConcurrentP1Entered.resolve();
          return alphaConcurrentP1Gate.promise;
        }
        if (url.pathname === '/api/v1/drive/items') {
          return jsonResponse(makeDriveListing([]));
        }
        if (url.pathname === '/api/v1/sync/changes') {
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({}, 404);
      },
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
      capabilities: ['drive', 'drive_recursive_list'],
      fetchImpl: async (input) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        );
        if (
          url.pathname === '/api/v1/drive/items' &&
          url.searchParams.get('recursive') === 'true'
        ) {
          const cursor = url.searchParams.get('cursor');
          if (cursor === 'p2') {
            return jsonResponse(makeDriveListing([sharedItemB2]), 200, {
              'X-Outpost-Latest-Seq': '22',
            });
          }
          betaRunNumber += 1;
          if (betaRunNumber === 1) {
            return jsonResponse(makeDriveListing([sharedItemB1]), 200, {
              'X-Outpost-Latest-Seq': '20',
            });
          }
          betaConcurrentP1Entered.resolve();
          return betaConcurrentP1Gate.promise;
        }
        if (url.pathname === '/api/v1/drive/items') {
          return jsonResponse(makeDriveListing([]));
        }
        if (url.pathname === '/api/v1/sync/changes') {
          return jsonResponse({ items: [], has_more: false });
        }
        if (url.pathname === '/api/v1/drive/tags') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({}, 404);
      },
    });

    try {
      // 1. Mutex isolation: hold bundle A's prefetch open while bundle B completes immediately.
      const prefetchA1 = bundleA.stores.drive.prefetchBackground({
        now: '2026-12-20T10:00:00.000Z',
      });
      await alphaMutexEntered.promise;

      const resB1 = await bundleB.stores.drive.prefetchBackground({
        now: '2026-12-20T10:00:00.000Z',
      });
      expect(resB1.treeComplete).toBe(true);
      expect((await bundleB.stores.drive.readItem('drv_shared_prefetch'))?.name).toBe(
        'BetaSharedRun1.txt',
      );

      alphaMutexGate.resolve(
        jsonResponse(makeDriveListing([survivingItemA]), 200, {
          'X-Outpost-Latest-Seq': '10',
        }),
      );
      await prefetchA1;

      // 2. Concurrent tombstone-hook isolation: hold BOTH bundle A and bundle B active in-flight
      //    recursive prefetches simultaneously, reconcile a delete for `drv_shared_prefetch` on
      //    bundle A ONLY, then release both prefetches to page 2 (fresh post-delete fence tokens).
      const prefetchA2 = bundleA.stores.drive.prefetchBackground({
        now: '2026-12-20T10:05:00.000Z',
      });
      const prefetchB2 = bundleB.stores.drive.prefetchBackground({
        now: '2026-12-20T10:05:00.000Z',
      });
      await Promise.all([alphaConcurrentP1Entered.promise, betaConcurrentP1Entered.promise]);

      const reconcileA = await bundleA.stores.reconcileSyncChanges([
        {
          seq: 11,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'drv_shared_prefetch',
          op: 'delete',
        },
      ]);
      expect(reconcileA.ok).toBe(true);

      alphaConcurrentP1Gate.resolve(
        jsonResponse(
          makeDriveListing([survivingItemA], { has_more: true, next_cursor: 'p2' }),
          200,
          { 'X-Outpost-Latest-Seq': '12' },
        ),
      );
      betaConcurrentP1Gate.resolve(
        jsonResponse(makeDriveListing([], { has_more: true, next_cursor: 'p2' }), 200, {
          'X-Outpost-Latest-Seq': '22',
        }),
      );
      const [resA2, resB2] = await Promise.all([prefetchA2, prefetchB2]);
      expect(resA2.aborted).toBe(false);
      expect(resB2.aborted).toBe(false);
      expect(resB2.treeComplete).toBe(true);

      // Bundle A's tombstone hook excluded `drv_shared_prefetch` on page 2 without touching bundle B's
      // simultaneously active prefetch run, which cached `BetaSharedConcurrent.txt` cleanly.
      expect(await bundleA.stores.drive.readItem('drv_shared_prefetch')).toBeNull();
      expect((await bundleA.stores.drive.readItem('drv_alpha_only'))?.name).toBe(
        'AlphaSurvivor.txt',
      );
      expect((await bundleB.stores.drive.readItem('drv_shared_prefetch'))?.name).toBe(
        'BetaSharedConcurrent.txt',
      );
    } finally {
      alphaMutexGate.resolve(jsonResponse(makeDriveListing([])));
      alphaConcurrentP1Gate.resolve(jsonResponse(makeDriveListing([])));
      betaConcurrentP1Gate.resolve(jsonResponse(makeDriveListing([])));
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });

  it('isolates Drive per-ID write-order epochs across two (Instance, User) bundles (#1742)', async () => {
    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
    });

    try {
      // Capture older pre-request tokens on both bundles.
      const olderTokenA = bundleA.stores.drive.captureFenceToken();
      const olderTokenB = bundleB.stores.drive.captureFenceToken();

      // Commit a newer replay projection for the same item ID on bundle A ONLY.
      const newerTokenA = bundleA.stores.drive.captureFenceToken();
      const replayA = await bundleA.stores.drive.projectReplayedItem(
        makeDriveItem({ id: 'drv_order_shared', name: 'Alpha Replayed v2', write_etag: 'etag_v2' }),
        {
          fenceToken: newerTokenA,
          expectedGeneration: bundleA.stores.drive.captureGeneration(),
        },
      );
      expect(replayA.ok).toBe(true);
      expect(replayA.writtenCount).toBe(1);

      // Attempt stale older-token upserts for the exact same ID on both bundles.
      const staleWriteA = await bundleA.stores.drive.upsertCachedItems(
        [makeDriveItem({ id: 'drv_order_shared', name: 'Older Page v1', write_etag: 'etag_v1' })],
        { fenceToken: olderTokenA },
      );
      const independentWriteB = await bundleB.stores.drive.upsertCachedItems(
        [makeDriveItem({ id: 'drv_order_shared', name: 'Beta Fresh v1', write_etag: 'etag_b1' })],
        { fenceToken: olderTokenB },
      );

      expect(staleWriteA.ok).toBe(true);
      expect(staleWriteA.staleDroppedCount).toBe(1);
      expect(staleWriteA.writtenCount).toBe(0);
      expect((await bundleA.stores.drive.readItem('drv_order_shared'))?.name).toBe(
        'Alpha Replayed v2',
      );

      expect(independentWriteB.ok).toBe(true);
      expect(independentWriteB.staleDroppedCount).toBe(0);
      expect(independentWriteB.writtenCount).toBe(1);
      expect((await bundleB.stores.drive.readItem('drv_order_shared'))?.name).toBe('Beta Fresh v1');
    } finally {
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });

  it('isolates Drive tombstone fences (sync delete & confirmed 404) and rebuild-generation state across two bundles (#1742)', async () => {
    const fenceGateA = createDeferred<Response>();
    const fenceGateB = createDeferred<Response>();
    const genGateA = createDeferred<Response>();
    const genGateB = createDeferred<Response>();
    let fenceFetchedA = false;
    let fenceFetchedB = false;

    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
      fetchImpl: async (input) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        );
        if (url.pathname === '/api/v1/drive/items/drv_fence_shared') {
          fenceFetchedA = true;
          return fenceGateA.promise;
        }
        if (url.pathname === '/api/v1/drive/items/drv_404_shared') {
          return jsonResponse({ detail: 'Item not found' }, 404);
        }
        if (url.pathname === '/api/v1/drive/items/drv_gen_shared') {
          return genGateA.promise;
        }
        return jsonResponse({}, 404);
      },
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
      fetchImpl: async (input) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        );
        if (url.pathname === '/api/v1/drive/items/drv_fence_shared') {
          fenceFetchedB = true;
          return fenceGateB.promise;
        }
        if (url.pathname === '/api/v1/drive/items/drv_404_shared') {
          return jsonResponse(
            makeDriveItem({ id: 'drv_404_shared', name: 'Beta Live 404 ID.txt' }),
          );
        }
        if (url.pathname === '/api/v1/drive/items/drv_gen_shared') {
          return genGateB.promise;
        }
        return jsonResponse({}, 404);
      },
    });

    try {
      // 1. Sync tombstone fence on bundle A must not fence bundle B's identical Drive item ID.
      const inFlightFenceA = bundleA.stores.drive.fetchItem({ id: 'drv_fence_shared' });
      const inFlightFenceB = bundleB.stores.drive.fetchItem({ id: 'drv_fence_shared' });
      await flushMicrotasks(10);
      expect(fenceFetchedA).toBe(true);
      expect(fenceFetchedB).toBe(true);

      bundleA.stores.markSyncTombstones([
        {
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'drv_fence_shared',
          op: 'delete',
        },
      ]);

      fenceGateA.resolve(
        jsonResponse(makeDriveItem({ id: 'drv_fence_shared', name: 'Alpha Stale.txt' })),
      );
      fenceGateB.resolve(
        jsonResponse(makeDriveItem({ id: 'drv_fence_shared', name: 'Beta Live.txt' })),
      );
      const [resFenceA, resFenceB] = await Promise.all([inFlightFenceA, inFlightFenceB]);
      expect(resFenceA.cacheWrite.droppedByFence).toBe(true);
      expect(await bundleA.stores.drive.readItem('drv_fence_shared')).toBeNull();
      expect(resFenceB.cacheWrite.committed).toBe(true);
      expect((await bundleB.stores.drive.readItem('drv_fence_shared'))?.name).toBe('Beta Live.txt');

      // 2. Confirmed HTTP 404 on bundle A must not fence bundle B's identical Drive item ID.
      await expect(
        bundleA.stores.drive.fetchItem({ id: 'drv_404_shared', showHidden: true }),
      ).rejects.toThrow();
      const res404B = await bundleB.stores.drive.fetchItem({
        id: 'drv_404_shared',
        showHidden: true,
      });
      expect(res404B.cacheWrite.committed).toBe(true);
      expect((await bundleB.stores.drive.readItem('drv_404_shared'))?.name).toBe(
        'Beta Live 404 ID.txt',
      );
      expect(await bundleA.stores.drive.readItem('drv_404_shared')).toBeNull();

      // 3. CacheStore rebuild generation increment on bundle A must not affect bundle B.
      const inFlightGenA = bundleA.stores.drive.fetchItem({ id: 'drv_gen_shared' });
      const inFlightGenB = bundleB.stores.drive.fetchItem({ id: 'drv_gen_shared' });
      await flushMicrotasks(10);

      await bundleA.env.cache.rebuild();
      expect(bundleA.env.cache.getRebuildGeneration()).toBe(1);
      expect(bundleB.env.cache.getRebuildGeneration()).toBe(0);

      genGateA.resolve(
        jsonResponse(makeDriveItem({ id: 'drv_gen_shared', name: 'Alpha Pre-Rebuild.txt' })),
      );
      genGateB.resolve(
        jsonResponse(makeDriveItem({ id: 'drv_gen_shared', name: 'Beta Unaffected.txt' })),
      );
      const [resGenA, resGenB] = await Promise.all([inFlightGenA, inFlightGenB]);
      expect(resGenA.cacheWrite.status).toBe('skipped');
      expect(resGenA.cacheWrite.skipReason).toBe('stale_generation');
      expect(await bundleA.stores.drive.readItem('drv_gen_shared')).toBeNull();

      expect(resGenB.cacheWrite.committed).toBe(true);
      expect((await bundleB.stores.drive.readItem('drv_gen_shared'))?.name).toBe(
        'Beta Unaffected.txt',
      );
    } finally {
      fenceGateA.resolve(jsonResponse({}));
      fenceGateB.resolve(jsonResponse({}));
      genGateA.resolve(jsonResponse({}));
      genGateB.resolve(jsonResponse({}));
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });

  it('isolates stores.contacts write queues, teardown, tombstone fences (sync delete & HTTP 404), and rebuild generations across two (Instance, User) bundles (#1729)', async () => {
    const fetchAGate = createDeferred<Response>();
    const fetchBGate = createDeferred<Response>();
    const rebuildAGate = createDeferred<Response>();
    const rebuildBGate = createDeferred<Response>();
    let aDetailFetched = false;
    let bDetailFetched = false;

    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/contacts/cnt_shared')) {
          aDetailFetched = true;
          return fetchAGate.promise;
        }
        if (url.endsWith('/api/v1/contacts/cnt_404')) {
          return jsonResponse({ code: 'not_found', message: 'Not found' }, 404);
        }
        if (url.endsWith('/api/v1/contacts/cnt_rebuild')) {
          return rebuildAGate.promise;
        }
        return jsonResponse({});
      },
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
      fetchImpl: async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/v1/contacts/cnt_shared')) {
          bDetailFetched = true;
          return fetchBGate.promise;
        }
        if (url.endsWith('/api/v1/contacts/cnt_404')) {
          return jsonResponse(
            makeContactDetail({
              id: 'cnt_404',
              address_book_id: 'ab_beta',
              display_name: 'Beta Live 404 Twin',
            }),
          );
        }
        if (url.endsWith('/api/v1/contacts/cnt_rebuild')) {
          return rebuildBGate.promise;
        }
        return jsonResponse({});
      },
    });

    const holdATx = createDeferred<void>();
    const enteredATx = createDeferred<void>();

    try {
      // 1. Tombstone fence isolation (sync delete on bundle A does NOT fence bundle B's identical contact ID).
      const inFlightA = bundleA.stores.contacts.fetchContactDetail({ contactId: 'cnt_shared' });
      const inFlightB = bundleB.stores.contacts.fetchContactDetail({ contactId: 'cnt_shared' });
      await flushMicrotasks(10);
      expect(aDetailFetched).toBe(true);
      expect(bDetailFetched).toBe(true);

      bundleA.stores.markSyncTombstones([
        {
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'cnt_shared',
          op: 'delete',
        },
      ]);

      fetchAGate.resolve(
        jsonResponse(
          makeContactDetail({
            id: 'cnt_shared',
            address_book_id: 'ab_alpha',
            display_name: 'Stale Alpha Contact',
          }),
        ),
      );
      fetchBGate.resolve(
        jsonResponse(
          makeContactDetail({
            id: 'cnt_shared',
            address_book_id: 'ab_beta',
            display_name: 'Live Beta Contact',
          }),
        ),
      );

      const [resA, resB] = await Promise.all([inFlightA, inFlightB]);
      expect(resA.cacheCommitted).toBe(false);
      expect(resB.cacheCommitted).toBe(true);
      expect(await bundleA.stores.contacts.readContact('cnt_shared')).toBeNull();
      expect((await bundleB.stores.contacts.readContact('cnt_shared'))?.displayName).toBe(
        'Live Beta Contact',
      );
      expect(await bundleA.stores.search.searchContacts('Stale Alpha')).toEqual([]);
      expect(
        (await bundleB.stores.search.searchContacts('Live Beta')).map((h) => h.contactId),
      ).toEqual(['cnt_shared']);

      // 2. HTTP 404 fence isolation (404 on bundle A does NOT fence bundle B's identical contact ID).
      await expect(
        bundleA.stores.contacts.fetchContactDetail({ contactId: 'cnt_404' }),
      ).rejects.toThrow();
      const beta404 = await bundleB.stores.contacts.fetchContactDetail({ contactId: 'cnt_404' });
      expect(beta404.cacheCommitted).toBe(true);
      expect((await bundleB.stores.contacts.readContact('cnt_404'))?.displayName).toBe(
        'Beta Live 404 Twin',
      );
      expect(await bundleA.stores.contacts.readContact('cnt_404')).toBeNull();

      // 3. Cache rebuild-generation isolation across bundles.
      const rebuildInFlightA = bundleA.stores.contacts.fetchContactDetail({
        contactId: 'cnt_rebuild',
      });
      const rebuildInFlightB = bundleB.stores.contacts.fetchContactDetail({
        contactId: 'cnt_rebuild',
      });
      await flushMicrotasks(10);

      await bundleA.env.cache.rebuild();
      expect(bundleA.env.cache.getRebuildGeneration()).toBe(1);
      expect(bundleB.env.cache.getRebuildGeneration()).toBe(0);

      rebuildAGate.resolve(
        jsonResponse(
          makeContactDetail({
            id: 'cnt_rebuild',
            address_book_id: 'ab_alpha',
            display_name: 'Alpha Pre-Rebuild Contact',
          }),
        ),
      );
      rebuildBGate.resolve(
        jsonResponse(
          makeContactDetail({
            id: 'cnt_rebuild',
            address_book_id: 'ab_beta',
            display_name: 'Beta Unaffected Contact',
          }),
        ),
      );

      const [rebuildResA, rebuildResB] = await Promise.all([rebuildInFlightA, rebuildInFlightB]);
      expect(rebuildResA.cacheCommitted).toBe(false);
      expect(rebuildResA.cacheWriteOutcome).toBe('skipped');
      expect(await bundleA.stores.contacts.readContact('cnt_rebuild')).toBeNull();
      expect(rebuildResB.cacheCommitted).toBe(true);
      expect((await bundleB.stores.contacts.readContact('cnt_rebuild'))?.displayName).toBe(
        'Beta Unaffected Contact',
      );

      // 4. Write queue & teardown isolation across bundles.
      const blockingATx = bundleA.env.cache.withTransaction(async () => {
        enteredATx.resolve();
        await holdATx.promise;
      });
      await enteredATx.promise;

      const queuedContactWriteA = bundleA.stores.contacts.upsertFromDetail(
        makeContactDetail({
          id: 'cnt_queued',
          address_book_id: 'ab_alpha',
          display_name: 'Alpha Queued Contact',
        }),
        'etag_alpha_queued',
      );

      const immediateContactWriteB = await bundleB.stores.contacts.upsertFromDetail(
        makeContactDetail({
          id: 'cnt_queued',
          address_book_id: 'ab_beta',
          display_name: 'Beta Independent Contact',
        }),
        'etag_beta_queued',
      );
      expect(immediateContactWriteB.ok).toBe(true);
      expect((await bundleB.stores.contacts.readContact('cnt_queued'))?.displayName).toBe(
        'Beta Independent Contact',
      );

      const teardownA = bundleA.env.runSessionTeardown();
      await flushMicrotasks(10);
      holdATx.resolve();
      await blockingATx;
      const queuedAResult = await queuedContactWriteA;
      await teardownA;

      expect(queuedAResult.ok).toBe(false);
      expect(queuedAResult.stoppedReason).toBe('teardown');

      // Bundle B remains fully live after bundle A teardown, including sync reconciliation.
      const reconcileB = await bundleB.stores.reconcileSyncChanges([
        {
          seq: 10,
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'cnt_queued',
          op: 'delete',
        },
      ]);
      expect(reconcileB.ok).toBe(true);
      expect(await bundleB.stores.contacts.readContact('cnt_queued')).toBeNull();
    } finally {
      fetchAGate.resolve(jsonResponse({}));
      fetchBGate.resolve(jsonResponse({}));
      rebuildAGate.resolve(jsonResponse({}));
      rebuildBGate.resolve(jsonResponse({}));
      holdATx.resolve();
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });

  it('wires stores.drive end-to-end through createMobileAppStores(ctx) including Phase 1 reconciliation, tombstone/live-upsert hooks, and teardown cleanup (#1742)', async () => {
    const recursivePage1Entered = createDeferred<void>();
    const recursivePage1Gate = createDeferred<Response>();
    const folder = makeDriveItem({
      id: 'fld_e2e_1',
      kind: 'folder',
      name: 'Projects',
      path: 'Projects',
    });
    const childFile = makeDriveItem({
      id: 'fil_e2e_child',
      parent_id: 'fld_e2e_1',
      name: 'Roadmap.pdf',
      path: 'Projects/Roadmap.pdf',
    });
    const childNote = makeDriveItem({
      id: 'fil_e2e_note',
      parent_id: 'fld_e2e_1',
      name: 'Spec.md',
      path: 'Projects/Spec.md',
    });
    const midRunDeleted = makeDriveItem({
      id: 'fil_midrun_deleted',
      name: 'MidRunDeleted.txt',
      path: 'MidRunDeleted.txt',
    });
    const midRunRestored = makeDriveItem({
      id: 'fil_midrun_restored',
      name: 'MidRunRestored.txt',
      path: 'MidRunRestored.txt',
    });

    let tombstoneRegistrations = 0;
    let tombstoneUnsubscribes = 0;
    let liveUpsertRegistrations = 0;
    let liveUpsertUnsubscribes = 0;
    const tombstoneHookCalls: string[][] = [];
    const liveUpsertHookCalls: string[][] = [];
    const origCreateCoordinator = reconcileCoordinator.createSyncReconcileCoordinator;
    const coordinatorSpy = jest
      .spyOn(reconcileCoordinator, 'createSyncReconcileCoordinator')
      .mockImplementation((coordinatorOptions) => {
        const real = origCreateCoordinator(coordinatorOptions);
        return {
          ...real,
          registerDriveTombstoneHook(hook) {
            tombstoneRegistrations += 1;
            const wrappedHook: DriveTombstoneHook = (ids) => {
              tombstoneHookCalls.push([...ids]);
              hook(ids);
            };
            const unsub = real.registerDriveTombstoneHook(wrappedHook);
            return () => {
              tombstoneUnsubscribes += 1;
              unsub();
            };
          },
          registerDriveLiveUpsertHook(hook) {
            liveUpsertRegistrations += 1;
            const wrappedHook: DriveLiveUpsertHook = (ids) => {
              liveUpsertHookCalls.push([...ids]);
              hook(ids);
            };
            const unsub = real.registerDriveLiveUpsertHook(wrappedHook);
            return () => {
              liveUpsertUnsubscribes += 1;
              unsub();
            };
          },
        };
      });

    let env: StoreCoreTestContext | null = null;
    try {
      const bundle = await createScopedBundle({
        instanceUrl: 'https://alpha.example.test',
        familyId: 'fam_alpha',
        userId: 'usr_alpha',
        capabilities: ['drive', 'drive_recursive_list'],
        fetchImpl: async (input) => {
          const url = new URL(
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
          );
          if (url.pathname === '/api/v1/drive/items' && url.searchParams.get('view') === 'recent') {
            return jsonResponse(makeDriveListing([childFile]));
          }
          if (
            url.pathname === '/api/v1/drive/items' &&
            url.searchParams.get('recursive') === 'true'
          ) {
            if (url.searchParams.get('cursor') === 'p2') {
              return jsonResponse(makeDriveListing([midRunDeleted, midRunRestored]), 200, {
                'X-Outpost-Latest-Seq': '5',
              });
            }
            recursivePage1Entered.resolve();
            return recursivePage1Gate.promise;
          }
          if (url.pathname === '/api/v1/drive/items') {
            return jsonResponse(makeDriveListing([folder, childFile, childNote]));
          }
          if (url.pathname === '/api/v1/sync/changes') {
            return jsonResponse({ items: [], has_more: false });
          }
          if (url.pathname === '/api/v1/drive/tags') {
            return jsonResponse({ items: [] });
          }
          return jsonResponse({}, 404);
        },
      });
      env = bundle.env;
      const { stores } = bundle;

      expect(Object.isFrozen(stores)).toBe(true);
      expect(Object.isFrozen(stores.drive)).toBe(true);
      expect(tombstoneRegistrations).toBe(1);
      expect(liveUpsertRegistrations).toBe(1);
      expect(tombstoneUnsubscribes).toBe(0);
      expect(liveUpsertUnsubscribes).toBe(0);

      // 1. Fetch & cache Drive listing and Recent snapshot through `createMobileAppStores(ctx)`.
      const listed = await stores.drive.fetchListing({ view: 'folder', folderId: null });
      expect(listed.cacheWrite.committed).toBe(true);
      const recentFetch = await stores.drive.fetchListing({ view: 'recent' });
      expect(recentFetch.cacheWrite.committed).toBe(true);

      await stores.notes.upsertOfflineNotes([
        {
          noteId: 'fil_e2e_note',
          name: 'Spec.md',
          path: 'Projects/Spec.md',
          relPath: 'Spec.md',
          parentId: 'fld_e2e_1',
          noteFolderId: 'fld_e2e_1',
          inNoteFolder: true,
          pinned: false,
          title: 'Spec',
          content: 'Nested note content',
          tags: [],
          headings: [],
          etag: '"etag-fil-e2e-note"',
          modifiedAt: '2026-12-20T10:00:00.000Z',
        },
      ]);
      await recordRecentOpenedItem(env.cache, {
        pillar: 'drive',
        itemId: 'fil_e2e_child',
        title: 'Roadmap.pdf',
      });
      await recordRecentOpenedItem(env.cache, {
        pillar: 'notes',
        itemId: 'fil_e2e_note',
        title: 'Spec',
      });

      expect(await stores.search.searchDrive('Roadmap')).toHaveLength(1);
      expect(await stores.search.searchNotes('Nested note content')).toHaveLength(1);
      expect(await listRecentOpenedItems(env.cache)).toHaveLength(2);

      // 2. Phase 1 Drive reconciliation via `stores.reconcileSyncChanges` (zero legacy reconcilers!)
      //    atomically evicts folder + bulk + search + nested Note + recents + Recent snapshot.
      const reconcileRes = await stores.reconcileSyncChanges([
        {
          seq: 1,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'fld_e2e_1',
          op: 'delete',
        },
      ]);
      expect(reconcileRes.ok).toBe(true);
      expect(reconcileRes.chunksCommitted).toBe(1);
      expect(await stores.drive.readItem('fld_e2e_1')).toBeNull();
      expect(await stores.drive.readItem('fil_e2e_child')).toBeNull();
      expect(await stores.drive.readItem('fil_e2e_note')).toBeNull();
      expect(await stores.search.searchDrive('Roadmap')).toEqual([]);
      expect(await stores.search.searchNotes('Nested note content')).toEqual([]);
      expect(await listRecentOpenedItems(env.cache)).toEqual([]);
      const recentAfterDelete = await stores.drive.readListing({
        view: 'recent',
        folderId: null,
        sort: 'modified',
        order: 'desc',
        showHidden: false,
      });
      expect(recentAfterDelete.listing.items).toEqual([]);

      // 3. Coordinator tombstone AND live-upsert hooks wired through `createMobileAppStores(ctx)`
      //    cooperate with an active `stores.drive.prefetchBackground` run.
      const prefetchPromise = stores.drive.prefetchBackground({
        now: '2026-12-20T12:00:00.000Z',
      });
      await recursivePage1Entered.promise;

      // Delete both items mid-run (tombstone hook adds both to `deletedDuringRun`), then restore
      // `fil_midrun_restored` via a live Drive upsert (live-upsert hook clears it from
      // `deletedDuringRun`). Page 2 captures a fresh fence token after the delete, so:
      // - `fil_midrun_deleted` is excluded ONLY because the tombstone hook fired,
      // - `fil_midrun_restored` is written ONLY because the live-upsert hook cleared it.
      await stores.reconcileSyncChanges([
        {
          seq: 2,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'fil_midrun_deleted',
          op: 'delete',
        },
        {
          seq: 3,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'fil_midrun_restored',
          op: 'delete',
        },
      ]);
      await stores.reconcileSyncChanges([
        {
          seq: 4,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'fil_midrun_restored',
          op: 'upsert',
        },
      ]);

      recursivePage1Gate.resolve(
        jsonResponse(
          makeDriveListing([midRunDeleted], { has_more: true, next_cursor: 'p2' }),
          200,
          { 'X-Outpost-Latest-Seq': '5' },
        ),
      );
      const prefetchRes = await prefetchPromise;
      expect(prefetchRes.aborted).toBe(false);
      expect(await stores.drive.readItem('fil_midrun_deleted')).toBeNull();
      expect((await stores.drive.readItem('fil_midrun_restored'))?.name).toBe('MidRunRestored.txt');

      // 4. Session teardown drains cleanly and detaches both Drive hooks exactly once before `cache.db` closes.
      const tombstoneCallsBeforeTeardown = tombstoneHookCalls.length;
      const liveUpsertCallsBeforeTeardown = liveUpsertHookCalls.length;
      expect(tombstoneCallsBeforeTeardown).toBeGreaterThan(0);
      expect(liveUpsertCallsBeforeTeardown).toBeGreaterThan(0);

      await env.runSessionTeardown();
      expect(env.events).toEqual(['teardown:start', 'teardown:done', 'storage:close']);
      expect(tombstoneUnsubscribes).toBe(1);
      expect(liveUpsertUnsubscribes).toBe(1);

      // Post-teardown tombstone marking must not invoke the detached Drive tombstone hook.
      stores.markSyncTombstones([
        {
          seq: 99,
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'fil_post_teardown',
          op: 'delete',
        },
      ]);
      expect(tombstoneHookCalls).toHaveLength(tombstoneCallsBeforeTeardown);

      // Subsequent Drive writes skip cleanly with `stoppedReason: 'teardown'`.
      const postTeardownWrite = await stores.drive.upsertCachedItems([midRunRestored]);
      expect(postTeardownWrite.ok).toBe(false);
      expect(postTeardownWrite.stoppedReason).toBe('teardown');
    } finally {
      coordinatorSpy.mockRestore();
      recursivePage1Gate.resolve(jsonResponse(makeDriveListing([])));
      if (env) {
        await env.cleanup();
      }
    }
  });

  it('isolates stores.notes fences (sync delete & confirmed 404), per-ID + metadata write epochs, Scratchpad epochs, and rebuild generations across two (Instance, User) bundles (#1765)', async () => {
    const fenceGateA = createDeferred<Response>();
    const fenceGateB = createDeferred<Response>();
    const genGateA = createDeferred<Response>();
    const genGateB = createDeferred<Response>();
    let fenceFetchedA = false;
    let fenceFetchedB = false;
    let alphaFolderCall = 0;

    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
      fetchImpl: async (input) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        );
        if (url.pathname === '/api/v1/notes/nt_fence_shared') {
          fenceFetchedA = true;
          return fenceGateA.promise;
        }
        if (url.pathname === '/api/v1/notes/nt_404_shared') {
          return jsonResponse({ detail: 'Note not found' }, 404);
        }
        if (url.pathname === '/api/v1/notes/nt_gen_shared') {
          return genGateA.promise;
        }
        if (url.pathname === '/api/v1/notes/folders') {
          alphaFolderCall += 1;
          return jsonResponse(
            makeNoteFolderList(
              alphaFolderCall === 1 ? 'Alpha Folders v2' : 'Alpha Folders Stale v1',
            ),
          );
        }
        return jsonResponse({}, 404);
      },
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
      fetchImpl: async (input) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        );
        if (url.pathname === '/api/v1/notes/nt_fence_shared') {
          fenceFetchedB = true;
          return fenceGateB.promise;
        }
        if (url.pathname === '/api/v1/notes/nt_404_shared') {
          return jsonResponse(
            makeNoteDocument({
              id: 'nt_404_shared',
              title: 'Beta Live 404 Note',
              content: 'Beta 404 twin body',
            }),
          );
        }
        if (url.pathname === '/api/v1/notes/nt_gen_shared') {
          return genGateB.promise;
        }
        if (url.pathname === '/api/v1/notes/folders') {
          return jsonResponse(makeNoteFolderList('Beta Folders v1'));
        }
        return jsonResponse({}, 404);
      },
    });

    try {
      // 1. Tombstone fences (sync delete & confirmed HTTP 404) for identical Note IDs.
      const inFlightFenceA = bundleA.stores.notes.fetchNote({ noteId: 'nt_fence_shared' });
      const inFlightFenceB = bundleB.stores.notes.fetchNote({ noteId: 'nt_fence_shared' });
      await flushMicrotasks(10);
      expect(fenceFetchedA).toBe(true);
      expect(fenceFetchedB).toBe(true);

      bundleA.stores.markSyncTombstones([
        {
          pillar: 'notes',
          resource_type: 'note',
          resource_id: 'nt_fence_shared',
          op: 'delete',
        },
      ]);

      fenceGateA.resolve(
        jsonResponse(
          makeNoteDocument({
            id: 'nt_fence_shared',
            title: 'Alpha Stale Note',
            content: 'AlphaStaleBodyToken',
          }),
        ),
      );
      fenceGateB.resolve(
        jsonResponse(
          makeNoteDocument({
            id: 'nt_fence_shared',
            title: 'Beta Live Note',
            content: 'BetaLiveBodyToken',
          }),
        ),
      );
      const [resFenceA, resFenceB] = await Promise.all([inFlightFenceA, inFlightFenceB]);
      expect(resFenceA.cacheWrite.droppedByFence).toBe(true);
      expect(await bundleA.stores.notes.readNote('nt_fence_shared')).toBeNull();
      expect(await bundleA.stores.search.searchNotes('AlphaStaleBodyToken')).toEqual([]);

      expect(resFenceB.cacheWrite.committed).toBe(true);
      expect((await bundleB.stores.notes.readNote('nt_fence_shared'))?.title).toBe(
        'Beta Live Note',
      );
      expect(
        (await bundleB.stores.search.searchNotes('BetaLiveBodyToken')).map((h) => h.noteId),
      ).toEqual(['nt_fence_shared']);

      // Confirmed HTTP 404 on bundle A must not fence bundle B's identical Note ID.
      await expect(bundleA.stores.notes.fetchNote({ noteId: 'nt_404_shared' })).rejects.toThrow();
      const res404B = await bundleB.stores.notes.fetchNote({ noteId: 'nt_404_shared' });
      expect(res404B.cacheWrite.committed).toBe(true);
      expect((await bundleB.stores.notes.readNote('nt_404_shared'))?.title).toBe(
        'Beta Live 404 Note',
      );
      expect(await bundleA.stores.notes.readNote('nt_404_shared')).toBeNull();

      // 2. Per-ID write-order epoch isolation for identical Note IDs.
      const olderNoteTokenA = bundleA.stores.notes.captureFenceToken();
      const olderNoteTokenB = bundleB.stores.notes.captureFenceToken();
      const newerWriteA = await bundleA.stores.notes.writeNoteDocument(
        makeNoteDocument({
          id: 'nt_epoch_shared',
          title: 'Alpha Committed v2',
          content: 'Alpha v2 body',
          etag: '"etag-a2"',
        }),
        { confirmedMutation: true },
      );
      expect(newerWriteA.ok).toBe(true);
      expect(newerWriteA.written).toBe(true);

      const staleUpsertA = await bundleA.stores.notes.upsertOfflineNotes(
        [
          {
            noteId: 'nt_epoch_shared',
            title: 'Alpha Stale v1',
            name: 'Alpha Stale v1.md',
            path: 'Notes/Alpha Stale v1.md',
            relPath: 'Alpha Stale v1.md',
            parentId: 'fld_notes',
            noteFolderId: 'fld_notes',
            inNoteFolder: true,
            pinned: false,
            tags: [],
            headings: [],
            content: 'Alpha stale body',
            etag: '"etag-a1"',
            modifiedAt: '2026-12-20T09:00:00.000Z',
          },
        ],
        { fenceToken: olderNoteTokenA },
      );
      const independentUpsertB = await bundleB.stores.notes.upsertOfflineNotes(
        [
          {
            noteId: 'nt_epoch_shared',
            title: 'Beta Fresh v1',
            name: 'Beta Fresh v1.md',
            path: 'Notes/Beta Fresh v1.md',
            relPath: 'Beta Fresh v1.md',
            parentId: 'fld_notes',
            noteFolderId: 'fld_notes',
            inNoteFolder: true,
            pinned: false,
            tags: [],
            headings: [],
            content: 'Beta fresh body',
            etag: '"etag-b1"',
            modifiedAt: '2026-12-20T09:00:00.000Z',
          },
        ],
        { fenceToken: olderNoteTokenB },
      );

      expect(staleUpsertA.ok).toBe(true);
      expect(staleUpsertA.staleDroppedCount).toBe(1);
      expect(staleUpsertA.writtenCount).toBe(0);
      expect((await bundleA.stores.notes.readNote('nt_epoch_shared'))?.title).toBe(
        'Alpha Committed v2',
      );
      expect(independentUpsertB.ok).toBe(true);
      expect(independentUpsertB.staleDroppedCount).toBe(0);
      expect(independentUpsertB.writtenCount).toBe(1);
      expect((await bundleB.stores.notes.readNote('nt_epoch_shared'))?.title).toBe('Beta Fresh v1');

      // 3. Metadata write-order epoch isolation (`notes.folders_snapshot`).
      const olderMetaTokenA = bundleA.stores.notes.captureFenceToken();
      const olderMetaTokenB = bundleB.stores.notes.captureFenceToken();
      const newerMetaTokenA = bundleA.stores.notes.captureFenceToken();

      const newerFoldersA = await bundleA.stores.notes.fetchFolderTree({
        fenceToken: newerMetaTokenA,
      });
      expect(newerFoldersA.cacheWrite.committed).toBe(true);

      const staleFoldersA = await bundleA.stores.notes.fetchFolderTree({
        fenceToken: olderMetaTokenA,
      });
      const freshFoldersB = await bundleB.stores.notes.fetchFolderTree({
        fenceToken: olderMetaTokenB,
      });

      expect(staleFoldersA.cacheWrite.committed).toBe(false);
      expect(staleFoldersA.cacheWrite.staleDroppedCount).toBe(1);
      expect((await bundleA.stores.notes.readFolderTreeSnapshot())?.items?.[0]?.name).toBe(
        'Alpha Folders v2',
      );
      expect(freshFoldersB.cacheWrite.committed).toBe(true);
      expect((await bundleB.stores.notes.readFolderTreeSnapshot())?.items?.[0]?.name).toBe(
        'Beta Folders v1',
      );

      // 4. Scratchpad write-order epoch isolation (`notes.scratchpad.document`).
      const olderScratchTokenA = bundleA.stores.notes.captureFenceToken();
      const olderScratchTokenB = bundleB.stores.notes.captureFenceToken();
      const newerScratchA: ScratchpadDocument = {
        content: 'Alpha Scratchpad v2',
        etag: '"sp-a2"',
        updated_at: '2026-12-20T12:00:00.000Z',
      };
      const scratchCommitA = await bundleA.stores.notes.writeScratchpad(newerScratchA);
      expect(scratchCommitA.ok).toBe(true);
      expect(scratchCommitA.written).toBe(true);

      const staleScratchA = await bundleA.stores.notes.writeScratchpad(
        {
          content: 'Alpha Scratchpad Stale v1',
          etag: '"sp-a1"',
          updated_at: '2026-12-20T11:00:00.000Z',
        },
        { writeToken: olderScratchTokenA },
      );
      const freshScratchB = await bundleB.stores.notes.writeScratchpad(
        {
          content: 'Beta Scratchpad Fresh v1',
          etag: '"sp-b1"',
          updated_at: '2026-12-20T11:00:00.000Z',
        },
        { writeToken: olderScratchTokenB },
      );

      expect(staleScratchA.ok).toBe(true);
      expect(staleScratchA.written).toBe(false);
      expect(staleScratchA.droppedByStale).toBe(true);
      expect((await bundleA.stores.notes.readScratchpad())?.content).toBe('Alpha Scratchpad v2');

      expect(freshScratchB.ok).toBe(true);
      expect(freshScratchB.written).toBe(true);
      expect(freshScratchB.droppedByStale).toBe(false);
      expect((await bundleB.stores.notes.readScratchpad())?.content).toBe(
        'Beta Scratchpad Fresh v1',
      );

      // 5. CacheStore rebuild-generation isolation across bundles.
      const inFlightGenA = bundleA.stores.notes.fetchNote({ noteId: 'nt_gen_shared' });
      const inFlightGenB = bundleB.stores.notes.fetchNote({ noteId: 'nt_gen_shared' });
      await flushMicrotasks(10);

      await bundleA.env.cache.rebuild();
      expect(bundleA.env.cache.getRebuildGeneration()).toBe(1);
      expect(bundleB.env.cache.getRebuildGeneration()).toBe(0);

      genGateA.resolve(
        jsonResponse(
          makeNoteDocument({
            id: 'nt_gen_shared',
            title: 'Alpha Pre-Rebuild Note',
            content: 'Alpha pre-rebuild body',
          }),
        ),
      );
      genGateB.resolve(
        jsonResponse(
          makeNoteDocument({
            id: 'nt_gen_shared',
            title: 'Beta Unaffected Note',
            content: 'Beta unaffected body',
          }),
        ),
      );

      const [resGenA, resGenB] = await Promise.all([inFlightGenA, inFlightGenB]);
      expect(resGenA.cacheWrite.status).toBe('skipped');
      expect(resGenA.cacheWrite.skipReason).toBe('stale_generation');
      expect(await bundleA.stores.notes.readNote('nt_gen_shared')).toBeNull();

      expect(resGenB.cacheWrite.committed).toBe(true);
      expect((await bundleB.stores.notes.readNote('nt_gen_shared'))?.title).toBe(
        'Beta Unaffected Note',
      );
    } finally {
      fenceGateA.resolve(jsonResponse({}));
      fenceGateB.resolve(jsonResponse({}));
      genGateA.resolve(jsonResponse({}));
      genGateB.resolve(jsonResponse({}));
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });

  it('isolates stores.notes teardown draining and hydration tails across two (Instance, User) bundles (#1765)', async () => {
    const alphaBatchEntered = createDeferred<void>();
    const alphaBatchGate = createDeferred<Response>();
    const betaBatch1Entered = createDeferred<void>();
    const betaBatch1Gate = createDeferred<Response>();
    let betaBatchCallCount = 0;

    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
      capabilities: ['notes', 'notes_batch_content'],
      fetchImpl: async (input, init) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        );
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        if (url.pathname === '/api/v1/notes/batch') {
          alphaBatchEntered.resolve();
          return createAbortableGateResponse(alphaBatchGate.promise, signal);
        }
        return jsonResponse({}, 404);
      },
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
      capabilities: ['notes', 'notes_batch_content'],
      fetchImpl: async (input, init) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        );
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        if (url.pathname === '/api/v1/notes/batch') {
          betaBatchCallCount += 1;
          if (betaBatchCallCount === 1) {
            betaBatch1Entered.resolve();
            return createAbortableGateResponse(betaBatch1Gate.promise, signal);
          }
          return jsonResponse({
            items: [
              makeNoteBatchItem({
                id: 'nt_tail_post',
                title: 'Beta Post-A-Teardown Note',
                content: 'Beta tail still live',
              }),
            ],
            missing_ids: [],
            truncated_ids: [],
          });
        }
        return jsonResponse({}, 404);
      },
    });

    const holdATx = createDeferred<void>();
    const enteredATx = createDeferred<void>();

    try {
      // 1. Hold bundle A's hydration tail open via `queueSyncChanges` while bundle B's hydration
      //    tail runs independently without sharing any serialization queue with bundle A.
      bundleA.stores.notes.queueSyncChanges([
        {
          seq: 1,
          pillar: 'notes',
          resource_type: 'note_metadata',
          resource_id: 'nt_tail_shared',
          op: 'upsert',
        },
      ]);
      await alphaBatchEntered.promise;

      bundleB.stores.notes.queueSyncChanges([
        {
          seq: 1,
          pillar: 'notes',
          resource_type: 'note_metadata',
          resource_id: 'nt_tail_shared',
          op: 'upsert',
        },
      ]);
      await betaBatch1Entered.promise;

      // Also hold an active SQLite transaction + queued Notes write on bundle A to prove
      // write-queue + hydration-tail teardown draining on bundle A never touches bundle B.
      const blockingATx = bundleA.env.cache.withTransaction(async () => {
        enteredATx.resolve();
        await holdATx.promise;
      });
      await enteredATx.promise;

      const queuedNoteWriteA = bundleA.stores.notes.writeNoteDocument(
        makeNoteDocument({
          id: 'nt_queued_a',
          title: 'Alpha Queued During Teardown',
          content: 'Should cancel on teardown',
        }),
      );

      // Teardown bundle A: aborts bundle A's in-flight hydration batch, cancels queued write,
      // and drains strictly before `storage:close`.
      const teardownA = bundleA.env.runSessionTeardown();
      await flushMicrotasks(10);
      holdATx.resolve();
      await blockingATx;
      const queuedAResult = await queuedNoteWriteA;
      await teardownA;
      await bundleA.stores.notes.waitForIdle();

      expect(queuedAResult.ok).toBe(false);
      expect(queuedAResult.stoppedReason).toBe('teardown');
      expect(bundleA.env.events).toEqual(['teardown:start', 'teardown:done', 'storage:close']);

      // Post-teardown Notes write on bundle A skips cleanly with `stoppedReason: 'teardown'`.
      const postTeardownWriteA = await bundleA.stores.notes.upsertOfflineNotes([
        {
          noteId: 'nt_after_teardown',
          title: 'After Teardown',
          name: 'After Teardown.md',
          path: 'Notes/After Teardown.md',
          relPath: 'After Teardown.md',
          parentId: 'fld_notes',
          noteFolderId: 'fld_notes',
          inNoteFolder: true,
          pinned: false,
          tags: [],
          headings: [],
          content: 'Should not write',
          etag: '"etag-after"',
          modifiedAt: '2026-12-20T12:00:00.000Z',
        },
      ]);
      expect(postTeardownWriteA.ok).toBe(false);
      expect(postTeardownWriteA.stoppedReason).toBe('teardown');

      // 2. Bundle B's simultaneous hydration tail was NOT aborted or disturbed by bundle A's
      //    teardown and commits cleanly, and follow-up queued sync changes still hydrate.
      betaBatch1Gate.resolve(
        jsonResponse({
          items: [
            makeNoteBatchItem({
              id: 'nt_tail_shared',
              title: 'Beta Hydrated Live',
              content: 'Beta survived Alpha teardown',
            }),
          ],
          missing_ids: [],
          truncated_ids: [],
        }),
      );
      await bundleB.stores.notes.waitForIdle();
      expect((await bundleB.stores.notes.readNote('nt_tail_shared'))?.title).toBe(
        'Beta Hydrated Live',
      );

      bundleB.stores.notes.queueSyncChanges([
        {
          seq: 2,
          pillar: 'notes',
          resource_type: 'note_metadata',
          resource_id: 'nt_tail_post',
          op: 'upsert',
        },
      ]);
      await bundleB.stores.notes.waitForIdle();
      expect((await bundleB.stores.notes.readNote('nt_tail_post'))?.title).toBe(
        'Beta Post-A-Teardown Note',
      );
    } finally {
      holdATx.resolve();
      alphaBatchGate.resolve(jsonResponse({ items: [], missing_ids: [], truncated_ids: [] }));
      betaBatch1Gate.resolve(jsonResponse({ items: [], missing_ids: [], truncated_ids: [] }));
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });

  it('wires Drive lookupKnownNonNoteDriveIds and post-commit onNotePathsRewritten into stores.notes end-to-end, preventing an in-flight Notes batch from reverting a Drive folder path-prefix rewrite (#1765)', async () => {
    const requestedBatchIds: string[][] = [];
    const midRenameBatchEntered = createDeferred<void>();
    const midRenameBatchGate = createDeferred<Response>();
    let batchRequestNumber = 0;

    const { env, stores } = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
      capabilities: ['drive', 'notes', 'notes_batch_content'],
      fetchImpl: async (input, init) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        );
        if (url.pathname === '/api/v1/notes/batch') {
          const parsedBody =
            input instanceof Request
              ? ((await input.clone().json()) as { readonly item_ids?: readonly string[] })
              : typeof init?.body === 'string'
                ? (JSON.parse(init.body) as { readonly item_ids?: readonly string[] })
                : {};
          requestedBatchIds.push([...(parsedBody.item_ids ?? [])]);
          batchRequestNumber += 1;

          if (batchRequestNumber === 1) {
            return jsonResponse({
              items: [
                makeNoteBatchItem({
                  id: 'nt_spec',
                  title: 'Spec',
                  name: 'Spec.md',
                  path: 'Projects/Spec.md',
                  rel_path: 'Spec.md',
                  parent_id: 'fld_projects',
                  note_folder_id: 'fld_projects',
                  content: 'Initial hydrated spec body',
                  etag: '"etag-spec-1"',
                }),
              ],
              missing_ids: [],
              truncated_ids: [],
            });
          }

          if (batchRequestNumber === 2) {
            // Held in-flight DURING the Drive folder rename replay and returns stale pre-rename path.
            midRenameBatchEntered.resolve();
            return midRenameBatchGate.promise;
          }

          // Post-rename fresh batch returns the updated path and body.
          return jsonResponse({
            items: [
              makeNoteBatchItem({
                id: 'nt_spec',
                title: 'Spec',
                name: 'Spec.md',
                path: 'Archive/Spec.md',
                rel_path: 'Spec.md',
                parent_id: 'fld_projects',
                note_folder_id: 'fld_projects',
                content: 'Post-rename updated spec body',
                etag: '"etag-spec-3"',
              }),
            ],
            missing_ids: [],
            truncated_ids: [],
          });
        }
        return jsonResponse({}, 404);
      },
    });

    try {
      // Seed Drive folder + non-Markdown PDF + Markdown Note child into stores.drive.
      const projectsFolder = makeDriveItem({
        id: 'fld_projects',
        kind: 'folder',
        name: 'Projects',
        path: 'Projects',
      });
      const nonNotePdf = makeDriveItem({
        id: 'fil_spec_pdf',
        parent_id: 'fld_projects',
        kind: 'file',
        name: 'Roadmap.pdf',
        path: 'Projects/Roadmap.pdf',
        mime_type: 'application/pdf',
      });
      const noteDriveItem = makeDriveItem({
        id: 'nt_spec',
        parent_id: 'fld_projects',
        kind: 'file',
        name: 'Spec.md',
        path: 'Projects/Spec.md',
        mime_type: 'text/markdown',
      });
      const seedDrive = await stores.drive.upsertCachedItems([
        projectsFolder,
        nonNotePdf,
        noteDriveItem,
      ]);
      expect(seedDrive.ok).toBe(true);

      // 1. Injected `drive.lookupKnownNonNoteDriveIds` filters out the Drive folder and PDF
      //    so `stores.notes.refreshNoteIds` only requests `nt_spec` from `/api/v1/notes/batch`.
      const initialRefresh = await stores.notes.refreshNoteIds([
        'fld_projects',
        'fil_spec_pdf',
        'nt_spec',
      ]);
      expect(initialRefresh.hydratedIds).toEqual(['nt_spec']);
      expect(requestedBatchIds).toEqual([['nt_spec']]);
      expect((await stores.notes.readNote('nt_spec'))?.path).toBe('Projects/Spec.md');

      // 2. Capture Drive folder rename pre-dispatch token at T1 (before the Notes batch starts!).
      const driveRenameToken = stores.drive.captureFenceToken();
      const driveRenameGeneration = stores.drive.captureGeneration();

      // 3. Start a Notes hydration batch at T2 (DURING the in-flight Drive folder rename, so its
      //    batchToken > driveRenameToken) that will resolve with the stale pre-rename path.
      const staleMidRenameHydration = stores.notes.refreshNoteIds(['nt_spec']);
      await midRenameBatchEntered.promise;

      // 4. Commit Drive folder path-prefix rewrite (`Projects` -> `Archive`) at T3.
      //    `createMobileAppStores` wires `drive`'s `onNotePathsRewritten` post-commit callback
      //    into `notes.recordExternalNoteWrite(noteIds, Math.max(writeToken, notes.captureFenceToken()))`.
      const renameResult = await stores.drive.projectReplayedItem(
        makeDriveItem({
          id: 'fld_projects',
          kind: 'folder',
          name: 'Archive',
          path: 'Archive',
          write_etag: 'etag_folder_renamed',
        }),
        {
          fenceToken: driveRenameToken,
          expectedGeneration: driveRenameGeneration,
        },
      );
      expect(renameResult.ok).toBe(true);
      expect(renameResult.pathPrefixRewritten).toBe(true);
      expect(renameResult.rewrittenNotesCount).toBe(1);
      expect((await stores.notes.readNote('nt_spec'))?.path).toBe('Archive/Spec.md');

      // 5. Release the in-flight Notes batch (started at T2 during the Drive rename) carrying
      //    the stale pre-rename path `Projects/Spec.md`. The commit-time external write epoch
      //    MUST reject it as stale so `Archive/Spec.md` is NEVER reverted!
      midRenameBatchGate.resolve(
        jsonResponse({
          items: [
            makeNoteBatchItem({
              id: 'nt_spec',
              title: 'Spec',
              name: 'Spec.md',
              path: 'Projects/Spec.md',
              rel_path: 'Spec.md',
              parent_id: 'fld_projects',
              note_folder_id: 'fld_projects',
              content: 'Stale mid-rename batch body',
              etag: '"etag-spec-stale"',
            }),
          ],
          missing_ids: [],
          truncated_ids: [],
        }),
      );
      const staleBatchResult = await staleMidRenameHydration;
      expect(staleBatchResult.hydratedIds).toEqual([]);
      const noteAfterStaleBatch = await stores.notes.readNote('nt_spec');
      expect(noteAfterStaleBatch?.path).toBe('Archive/Spec.md');
      expect(noteAfterStaleBatch?.content).toBe('Initial hydrated spec body');

      // 6. A fresh Notes hydration batch started AFTER the Drive rename committed (at T4)
      //    has a newer token and updates the Note cleanly.
      const freshPostRenameHydration = await stores.notes.refreshNoteIds(['nt_spec']);
      expect(freshPostRenameHydration.hydratedIds).toEqual(['nt_spec']);
      const noteAfterFreshBatch = await stores.notes.readNote('nt_spec');
      expect(noteAfterFreshBatch?.path).toBe('Archive/Spec.md');
      expect(noteAfterFreshBatch?.content).toBe('Post-rename updated spec body');

      // 7. A concurrent `notes/note_pin` upsert or `notes/note` delete arriving via
      //    `reconcileSyncChanges` WHILE a Drive folder rename replay (`projectReplayedItem`) is
      //    still pending on the FTS write lane MUST NOT be dropped by the commit-time
      //    path-rewrite epoch recorded when the rename finishes.
      await stores.notes.upsertOfflineNotes([
        {
          noteId: 'nt_spec_del',
          title: 'Delete During Rename',
          name: 'DeleteDuringRename.md',
          path: 'Archive/DeleteDuringRename.md',
          relPath: 'DeleteDuringRename.md',
          parentId: 'fld_projects',
          noteFolderId: 'fld_projects',
          inNoteFolder: true,
          pinned: false,
          tags: [],
          headings: [],
          content: 'Delete me while folder renames',
          etag: '"etag-del-1"',
          modifiedAt: '2026-12-20T11:00:00.000Z',
        },
      ]);

      const holdFtsTx = createDeferred<void>();
      const enteredFtsTx = createDeferred<void>();
      let blockingTx: Promise<void> | null = null;
      try {
        blockingTx = env.cache.withTransaction(async () => {
          enteredFtsTx.resolve();
          await holdFtsTx.promise;
        });
        await enteredFtsTx.promise;

        const rename2Token = stores.drive.captureFenceToken();
        const rename2Generation = stores.drive.captureGeneration();
        const pendingRename = stores.drive.projectReplayedItem(
          makeDriveItem({
            id: 'fld_projects',
            kind: 'folder',
            name: 'Vault',
            path: 'Vault',
            write_etag: 'etag_folder_renamed_2',
          }),
          {
            fenceToken: rename2Token,
            expectedGeneration: rename2Generation,
          },
        );
        await flushMicrotasks(10);

        // Sync batch arrives while `pendingRename` is queued/pending: its `markEpoch` is captured
        // before `pendingRename` commits its commit-time path-rewrite token.
        const pendingPinAndDelete = stores.reconcileSyncChanges([
          {
            seq: 50,
            pillar: 'notes',
            resource_type: 'note_pin',
            resource_id: 'nt_spec',
            op: 'upsert',
          },
          {
            seq: 51,
            pillar: 'notes',
            resource_type: 'note',
            resource_id: 'nt_spec_del',
            op: 'delete',
          },
        ]);
        await flushMicrotasks(10);

        holdFtsTx.resolve();
        await blockingTx;
        blockingTx = null;
        const [rename2Result, syncResult] = await Promise.all([pendingRename, pendingPinAndDelete]);

        expect(rename2Result.ok).toBe(true);
        expect(rename2Result.pathPrefixRewritten).toBe(true);
        expect(rename2Result.rewrittenNotesCount).toBe(2);
        expect(syncResult.ok).toBe(true);
        expect(syncResult.notesEvicted).toBe(1);

        const finalNote = await stores.notes.readNote('nt_spec');
        expect(finalNote?.path).toBe('Vault/Spec.md');
        expect(finalNote?.pinned).toBe(true);
        expect(await stores.notes.readNote('nt_spec_del')).toBeNull();
      } finally {
        holdFtsTx.resolve();
        if (blockingTx) {
          await blockingTx;
        }
      }
    } finally {
      midRenameBatchGate.resolve(jsonResponse({ items: [], missing_ids: [], truncated_ids: [] }));
      await env.cleanup();
    }
  });

  it('isolates stores.mail fences (sync delete, parent folder delete, & confirmed 404), per-ID + metadata write epochs, ADR-0034 safe-HTML lane & epochs, and rebuild generations across two (Instance, User) bundles (#1788)', async () => {
    const fenceMsgGateA = createDeferred<Response>();
    const fenceMsgGateB = createDeferred<Response>();
    const parentFolderMsgGateA = createDeferred<Response>();
    const parentFolderMsgGateB = createDeferred<Response>();
    const genMsgGateA = createDeferred<Response>();
    const genMsgGateB = createDeferred<Response>();
    let fenceMsgFetchedA = false;
    let fenceMsgFetchedB = false;
    let parentMsgFetchedA = false;
    let parentMsgFetchedB = false;

    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
      fetchImpl: async (input) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        );
        if (url.pathname === '/api/v1/mail/messages/msg_fence_shared') {
          fenceMsgFetchedA = true;
          return fenceMsgGateA.promise;
        }
        if (url.pathname === '/api/v1/mail/messages/msg_parent_shared') {
          parentMsgFetchedA = true;
          return parentFolderMsgGateA.promise;
        }
        if (url.pathname === '/api/v1/mail/messages/msg_404_shared') {
          return jsonResponse({ detail: 'Message not found' }, 404);
        }
        if (url.pathname === '/api/v1/mail/messages/msg_gen_shared') {
          return genMsgGateA.promise;
        }
        return jsonResponse({}, 404);
      },
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
      fetchImpl: async (input) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        );
        if (url.pathname === '/api/v1/mail/messages/msg_fence_shared') {
          fenceMsgFetchedB = true;
          return fenceMsgGateB.promise;
        }
        if (url.pathname === '/api/v1/mail/messages/msg_parent_shared') {
          parentMsgFetchedB = true;
          return parentFolderMsgGateB.promise;
        }
        if (url.pathname === '/api/v1/mail/messages/msg_404_shared') {
          return jsonResponse(
            makeMailMessageDetail({
              id: 'msg_404_shared',
              thread_id: 'thr_404_shared',
              subject: 'Beta Live 404 Mail',
            }),
          );
        }
        if (url.pathname === '/api/v1/mail/messages/msg_gen_shared') {
          return genMsgGateB.promise;
        }
        return jsonResponse({}, 404);
      },
    });

    const holdATx = createDeferred<void>();
    const enteredATx = createDeferred<void>();

    try {
      // 1. Direct message sync tombstone fence isolation across identical message IDs.
      const inFlightFenceA = bundleA.stores.mail.fetchMessageDetail({
        messageId: 'msg_fence_shared',
      });
      const inFlightFenceB = bundleB.stores.mail.fetchMessageDetail({
        messageId: 'msg_fence_shared',
      });
      await flushMicrotasks(10);
      expect(fenceMsgFetchedA).toBe(true);
      expect(fenceMsgFetchedB).toBe(true);

      bundleA.stores.markSyncTombstones([
        {
          pillar: 'mail',
          resource_type: 'mail_message',
          resource_id: 'msg_fence_shared',
          op: 'delete',
        },
      ]);

      fenceMsgGateA.resolve(
        jsonResponse(
          makeMailMessageDetail({
            id: 'msg_fence_shared',
            thread_id: 'thr_fence_shared',
            subject: 'Alpha Stale Mail',
          }),
        ),
      );
      fenceMsgGateB.resolve(
        jsonResponse(
          makeMailMessageDetail({
            id: 'msg_fence_shared',
            thread_id: 'thr_fence_shared',
            subject: 'Beta Live Mail',
          }),
        ),
      );

      const [resFenceA, resFenceB] = await Promise.all([inFlightFenceA, inFlightFenceB]);
      expect(resFenceA.cacheWrite.committed).toBe(false);
      expect(resFenceA.cacheWrite.skippedFencedCount).toBe(1);
      expect(await bundleA.stores.mail.readMessageDetail('msg_fence_shared')).toBeNull();
      expect(resFenceB.cacheWrite.committed).toBe(true);
      expect((await bundleB.stores.mail.readMessageDetail('msg_fence_shared'))?.subject).toBe(
        'Beta Live Mail',
      );

      // 2. Parent-aware folder fence isolation across identical folder/message IDs.
      const inFlightParentA = bundleA.stores.mail.fetchMessageDetail({
        messageId: 'msg_parent_shared',
      });
      const inFlightParentB = bundleB.stores.mail.fetchMessageDetail({
        messageId: 'msg_parent_shared',
      });
      await flushMicrotasks(10);
      expect(parentMsgFetchedA).toBe(true);
      expect(parentMsgFetchedB).toBe(true);

      bundleA.stores.markSyncTombstones([
        {
          pillar: 'mail',
          resource_type: 'mail_folder',
          resource_id: 'fld_parent_shared',
          op: 'delete',
        },
      ]);

      parentFolderMsgGateA.resolve(
        jsonResponse(
          makeMailMessageDetail({
            id: 'msg_parent_shared',
            thread_id: 'thr_parent_shared',
            folder_id: 'fld_parent_shared',
            subject: 'Alpha Deleted Folder Mail',
          }),
        ),
      );
      parentFolderMsgGateB.resolve(
        jsonResponse(
          makeMailMessageDetail({
            id: 'msg_parent_shared',
            thread_id: 'thr_parent_shared',
            folder_id: 'fld_parent_shared',
            subject: 'Beta Live Folder Mail',
          }),
        ),
      );

      const [resParentA, resParentB] = await Promise.all([inFlightParentA, inFlightParentB]);
      expect(resParentA.cacheWrite.committed).toBe(false);
      expect(resParentA.cacheWrite.skippedFencedCount).toBe(1);
      expect(await bundleA.stores.mail.readMessageDetail('msg_parent_shared')).toBeNull();
      expect(resParentB.cacheWrite.committed).toBe(true);
      expect((await bundleB.stores.mail.readMessageDetail('msg_parent_shared'))?.subject).toBe(
        'Beta Live Folder Mail',
      );

      // 3. Confirmed HTTP 404 fence on bundle A must not fence bundle B's identical message ID.
      const res404A = await bundleA.stores.mail.fetchMessageDetail({ messageId: 'msg_404_shared' });
      expect(res404A.notFound).toBe(true);
      expect(await bundleA.stores.mail.readMessageDetail('msg_404_shared')).toBeNull();

      const res404B = await bundleB.stores.mail.fetchMessageDetail({ messageId: 'msg_404_shared' });
      expect(res404B.notFound).toBe(false);
      expect(res404B.cacheWrite.committed).toBe(true);
      expect((await bundleB.stores.mail.readMessageDetail('msg_404_shared'))?.subject).toBe(
        'Beta Live 404 Mail',
      );

      // 4. Per-ID & metadata write-order epoch isolation across bundles.
      const olderMsgTokenA = bundleA.stores.mail.captureFenceToken();
      const olderMsgTokenB = bundleB.stores.mail.captureFenceToken();
      const newerMsgWriteA = await bundleA.stores.mail.upsertMessages([
        {
          messageId: 'msg_epoch_shared',
          threadId: 'thr_epoch_shared',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-23T12:00:00.000Z',
          detail: makeMailMessageDetail({
            id: 'msg_epoch_shared',
            thread_id: 'thr_epoch_shared',
            subject: 'Alpha Committed v2',
          }),
        },
      ]);
      expect(newerMsgWriteA.ok).toBe(true);
      expect(newerMsgWriteA.writtenCount).toBe(1);

      const staleMsgWriteA = await bundleA.stores.mail.upsertMessages(
        [
          {
            messageId: 'msg_epoch_shared',
            threadId: 'thr_epoch_shared',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            dateIso: '2026-12-23T11:00:00.000Z',
            detail: makeMailMessageDetail({
              id: 'msg_epoch_shared',
              thread_id: 'thr_epoch_shared',
              subject: 'Alpha Stale v1',
            }),
          },
        ],
        { writeToken: olderMsgTokenA },
      );
      const freshMsgWriteB = await bundleB.stores.mail.upsertMessages(
        [
          {
            messageId: 'msg_epoch_shared',
            threadId: 'thr_epoch_shared',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            dateIso: '2026-12-23T11:00:00.000Z',
            detail: makeMailMessageDetail({
              id: 'msg_epoch_shared',
              thread_id: 'thr_epoch_shared',
              subject: 'Beta Fresh v1',
            }),
          },
        ],
        { writeToken: olderMsgTokenB },
      );
      expect(staleMsgWriteA.ok).toBe(true);
      expect(staleMsgWriteA.writtenCount).toBe(0);
      expect(staleMsgWriteA.skippedStaleCount).toBe(1);
      expect((await bundleA.stores.mail.readMessageDetail('msg_epoch_shared'))?.subject).toBe(
        'Alpha Committed v2',
      );
      expect(freshMsgWriteB.ok).toBe(true);
      expect(freshMsgWriteB.writtenCount).toBe(1);
      expect(freshMsgWriteB.skippedStaleCount).toBe(0);
      expect((await bundleB.stores.mail.readMessageDetail('msg_epoch_shared'))?.subject).toBe(
        'Beta Fresh v1',
      );

      // Metadata write-order epoch isolation (`mail:cached:folders`).
      const olderMetaTokenA = bundleA.stores.mail.captureFenceToken();
      const olderMetaTokenB = bundleB.stores.mail.captureFenceToken();
      const newerFoldersA = await bundleA.stores.mail.writeFolders([
        {
          id: 'fld_alpha_v2',
          account_id: 'acc_1',
          role: 'inbox',
          display_name: 'Alpha Folders v2',
          selectable: true,
        } as never,
      ]);
      expect(newerFoldersA.written).toBe(true);

      const staleFoldersA = await bundleA.stores.mail.writeFolders(
        [
          {
            id: 'fld_alpha_v1',
            account_id: 'acc_1',
            role: 'inbox',
            display_name: 'Alpha Folders Stale v1',
            selectable: true,
          } as never,
        ],
        { writeToken: olderMetaTokenA },
      );
      const freshFoldersB = await bundleB.stores.mail.writeFolders(
        [
          {
            id: 'fld_beta_v1',
            account_id: 'acc_1',
            role: 'inbox',
            display_name: 'Beta Folders Fresh v1',
            selectable: true,
          } as never,
        ],
        { writeToken: olderMetaTokenB },
      );
      expect(staleFoldersA.written).toBe(false);
      expect(staleFoldersA.skippedStale).toBe(true);
      expect((await bundleA.stores.mail.readFolders())?.[0]?.display_name).toBe('Alpha Folders v2');
      expect(freshFoldersB.written).toBe(true);
      expect(freshFoldersB.skippedStale).toBe(false);
      expect((await bundleB.stores.mail.readFolders())?.[0]?.display_name).toBe(
        'Beta Folders Fresh v1',
      );

      // 5. ADR-0034 safe-HTML write-epoch, exact-key `mail:html:<userId>:<messageId>`, and `'mail'` lane isolation.
      const olderHtmlTokenA = bundleA.stores.mail.captureFenceToken();
      const olderHtmlTokenB = bundleB.stores.mail.captureFenceToken();

      const newerHtmlA = await bundleA.stores.mail.saveSafeHtml(
        'msg_epoch_shared',
        makeSafeBlockedHtmlDoc('msg_epoch_shared', 'Alpha Safe HTML v2'),
      );
      expect(newerHtmlA.ok).toBe(true);
      expect(newerHtmlA.saved).toBe(true);
      expect(newerHtmlA.location).toBe('indexed');

      const staleHtmlA = await bundleA.stores.mail.saveSafeHtml(
        'msg_epoch_shared',
        makeSafeBlockedHtmlDoc('msg_epoch_shared', 'Alpha Safe HTML Stale v1'),
        { writeToken: olderHtmlTokenA },
      );
      const freshHtmlB = await bundleB.stores.mail.saveSafeHtml(
        'msg_epoch_shared',
        makeSafeBlockedHtmlDoc('msg_epoch_shared', 'Beta Safe HTML Fresh v1'),
        { writeToken: olderHtmlTokenB },
      );
      expect(staleHtmlA.saved).toBe(false);
      expect(staleHtmlA.rejectedReason).toBe('stale_epoch');
      expect((await bundleA.stores.mail.readSafeHtml('msg_epoch_shared'))?.html).toContain(
        'Alpha Safe HTML v2',
      );
      expect(freshHtmlB.saved).toBe(true);
      expect(freshHtmlB.location).toBe('indexed');
      expect((await bundleB.stores.mail.readSafeHtml('msg_epoch_shared'))?.html).toContain(
        'Beta Safe HTML Fresh v1',
      );

      // Unindexed legacy safe-HTML key uses each bundle's own `userId` (`usr_alpha` vs `usr_beta`),
      // and holding bundle A's SQLite tx / `'mail'` lane never blocks bundle B's safe-HTML lane.
      const blockingATx = bundleA.env.cache.withTransaction(async () => {
        enteredATx.resolve();
        await holdATx.promise;
      });
      await enteredATx.promise;

      const queuedHtmlA = bundleA.stores.mail.saveSafeHtml(
        'msg_legacy_lane',
        makeSafeBlockedHtmlDoc('msg_legacy_lane', 'Alpha Legacy Lane HTML'),
      );
      const immediateHtmlB = await bundleB.stores.mail.saveSafeHtml(
        'msg_legacy_lane',
        makeSafeBlockedHtmlDoc('msg_legacy_lane', 'Beta Independent Lane HTML'),
      );
      expect(immediateHtmlB.ok).toBe(true);
      expect(immediateHtmlB.saved).toBe(true);
      expect(immediateHtmlB.location).toBe('legacy');
      expect(await bundleB.env.cache.getValue('mail:html:usr_beta:msg_legacy_lane')).not.toBeNull();
      expect(await bundleB.env.cache.getValue('mail:html:usr_alpha:msg_legacy_lane')).toBeNull();

      holdATx.resolve();
      await blockingATx;
      const completedHtmlA = await queuedHtmlA;
      expect(completedHtmlA.ok).toBe(true);
      expect(completedHtmlA.saved).toBe(true);
      expect(completedHtmlA.location).toBe('legacy');
      expect(
        await bundleA.env.cache.getValue('mail:html:usr_alpha:msg_legacy_lane'),
      ).not.toBeNull();
      expect(await bundleA.env.cache.getValue('mail:html:usr_beta:msg_legacy_lane')).toBeNull();

      // 6. CacheStore rebuild-generation isolation across bundles.
      const inFlightGenA = bundleA.stores.mail.fetchMessageDetail({ messageId: 'msg_gen_shared' });
      const inFlightGenB = bundleB.stores.mail.fetchMessageDetail({ messageId: 'msg_gen_shared' });
      await flushMicrotasks(10);

      await bundleA.env.cache.rebuild();
      expect(bundleA.env.cache.getRebuildGeneration()).toBe(1);
      expect(bundleB.env.cache.getRebuildGeneration()).toBe(0);

      genMsgGateA.resolve(
        jsonResponse(
          makeMailMessageDetail({
            id: 'msg_gen_shared',
            thread_id: 'thr_gen_shared',
            subject: 'Alpha Pre-Rebuild Mail',
          }),
        ),
      );
      genMsgGateB.resolve(
        jsonResponse(
          makeMailMessageDetail({
            id: 'msg_gen_shared',
            thread_id: 'thr_gen_shared',
            subject: 'Beta Unaffected Mail',
          }),
        ),
      );

      const [resGenA, resGenB] = await Promise.all([inFlightGenA, inFlightGenB]);
      expect(resGenA.cacheWrite.status).toBe('skipped');
      expect(resGenA.cacheWrite.skipReason).toBe('stale_generation');
      expect(await bundleA.stores.mail.readMessageDetail('msg_gen_shared')).toBeNull();
      expect(resGenB.cacheWrite.committed).toBe(true);
      expect((await bundleB.stores.mail.readMessageDetail('msg_gen_shared'))?.subject).toBe(
        'Beta Unaffected Mail',
      );
    } finally {
      holdATx.resolve();
      fenceMsgGateA.resolve(jsonResponse({}));
      fenceMsgGateB.resolve(jsonResponse({}));
      parentFolderMsgGateA.resolve(jsonResponse({}));
      parentFolderMsgGateB.resolve(jsonResponse({}));
      genMsgGateA.resolve(jsonResponse({}));
      genMsgGateB.resolve(jsonResponse({}));
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });

  it('isolates stores.mail write queues, active background prefetch loops, and session teardown draining across two (Instance, User) bundles (#1788)', async () => {
    const alphaPrefetchEntered = createDeferred<void>();
    const alphaPrefetchGate = createDeferred<Response>();
    const betaPrefetchEntered = createDeferred<void>();
    const betaPrefetchGate = createDeferred<Response>();

    const bundleA = await createScopedBundle({
      instanceUrl: 'https://alpha.example.test',
      familyId: 'fam_alpha',
      userId: 'usr_alpha',
      fetchImpl: async (input, init) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        );
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        if (url.pathname === '/api/v1/mail/accounts') {
          alphaPrefetchEntered.resolve();
          return createAbortableGateResponse(alphaPrefetchGate.promise, signal);
        }
        return jsonResponse({ items: [] });
      },
    });
    const bundleB = await createScopedBundle({
      instanceUrl: 'https://beta.example.test',
      familyId: 'fam_beta',
      userId: 'usr_beta',
      fetchImpl: async (input, init) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        );
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        if (url.pathname === '/api/v1/mail/accounts') {
          betaPrefetchEntered.resolve();
          return createAbortableGateResponse(betaPrefetchGate.promise, signal);
        }
        if (url.pathname === '/api/v1/mail/folders') {
          return jsonResponse({ items: [] });
        }
        if (url.pathname === '/api/v1/mail/views') {
          return jsonResponse({ items: [] });
        }
        if (url.pathname === '/api/v1/mail/follow-ups/counts') {
          return jsonResponse({ due_count: 0, waiting_count: 0 });
        }
        if (url.pathname === '/api/v1/mail/snoozes/counts') {
          return jsonResponse({ conversation_count: 0, message_count: 0 });
        }
        if (url.pathname === '/api/v1/mail/vips') {
          return jsonResponse({ items: [], resolved_emails: [] });
        }
        if (url.pathname === '/api/v1/mail/follow-ups') {
          return jsonResponse({ due: [], due_count: 0, waiting: [], waiting_count: 0 });
        }
        if (url.pathname === '/api/v1/mail/drafts/view') {
          return jsonResponse({ items: [], has_more: false, next_cursor: null, total_count: 0 });
        }
        if (url.pathname === '/api/v1/mail/scheduled') {
          return jsonResponse({ items: [], has_more: false, next_cursor: null, total_count: 0 });
        }
        if (url.pathname === '/api/v1/mail/outbox') {
          return jsonResponse({ items: [] });
        }
        if (url.pathname === '/api/v1/mail/conversations') {
          return jsonResponse({ items: [], has_more: false, next_cursor: null });
        }
        return jsonResponse({}, 404);
      },
    });

    const holdATx = createDeferred<void>();
    const enteredATx = createDeferred<void>();

    try {
      // 1. Start simultaneous `stores.mail.prefetchBackground` runs on both bundles.
      let alphaPrefetchSettled = false;
      const prefetchA = bundleA.stores.mail.prefetchBackground({ budget: 'short' }).then((res) => {
        alphaPrefetchSettled = true;
        return res;
      });
      const prefetchB = bundleB.stores.mail.prefetchBackground({ budget: 'short' });
      await Promise.all([alphaPrefetchEntered.promise, betaPrefetchEntered.promise]);

      // 2. Hold an active SQLite tx on bundle A and queue a Mail write while bundle B writes freely.
      const blockingATx = bundleA.env.cache.withTransaction(async () => {
        enteredATx.resolve();
        await holdATx.promise;
      });
      await enteredATx.promise;

      const queuedWriteA = bundleA.stores.mail.upsertMessages([
        {
          messageId: 'msg_teardown_q',
          threadId: 'thr_teardown_q',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-23T12:00:00.000Z',
          detail: makeMailMessageDetail({
            id: 'msg_teardown_q',
            thread_id: 'thr_teardown_q',
            subject: 'Alpha Queued Mail',
          }),
        },
      ]);

      const immediateWriteB = await bundleB.stores.mail.upsertMessages([
        {
          messageId: 'msg_teardown_q',
          threadId: 'thr_teardown_q',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-23T12:00:00.000Z',
          detail: makeMailMessageDetail({
            id: 'msg_teardown_q',
            thread_id: 'thr_teardown_q',
            subject: 'Beta Independent Mail',
          }),
        },
      ]);
      expect(immediateWriteB.ok).toBe(true);
      expect((await bundleB.stores.mail.readMessageDetail('msg_teardown_q'))?.subject).toBe(
        'Beta Independent Mail',
      );

      // 3. Teardown bundle A: aborts and drains bundle A's active prefetch + queued write strictly
      //    before `storage:close`, without touching bundle B.
      const teardownA = bundleA.env.runSessionTeardown();
      await flushMicrotasks(10);
      holdATx.resolve();
      await blockingATx;
      const queuedWriteARes = await queuedWriteA;
      await teardownA;

      expect(alphaPrefetchSettled).toBe(true);
      const prefetchARes = await prefetchA;
      expect(prefetchARes.aborted).toBe(true);
      expect(queuedWriteARes.ok).toBe(false);
      expect(queuedWriteARes.stoppedReason).toBe('teardown');
      expect(bundleA.env.events).toEqual(['teardown:start', 'teardown:done', 'storage:close']);

      const postTeardownWriteA = await bundleA.stores.mail.upsertMessages([
        {
          messageId: 'msg_after_teardown',
          threadId: 'thr_after_teardown',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-23T12:05:00.000Z',
          detail: makeMailMessageDetail({ id: 'msg_after_teardown' }),
        },
      ]);
      expect(postTeardownWriteA.ok).toBe(false);
      expect(postTeardownWriteA.stoppedReason).toBe('teardown');

      // 4. Bundle B's simultaneous prefetch completes cleanly and subsequent Mail ops still work.
      betaPrefetchGate.resolve(
        jsonResponse({
          items: [
            {
              id: 'acc_beta',
              email: 'beta@example.test',
              display_name: 'Beta',
              provider: 'imap',
              include_in_all_inboxes: true,
              local_copy_window: '90d',
              state: 'connected',
            },
          ],
        }),
      );
      const prefetchBRes = await prefetchB;
      expect(prefetchBRes.aborted).toBe(false);
      expect((await bundleB.stores.mail.readAccounts())?.[0]?.id).toBe('acc_beta');

      const reconcileB = await bundleB.stores.reconcileSyncChanges([
        {
          seq: 10,
          pillar: 'mail',
          resource_type: 'mail_message',
          resource_id: 'msg_teardown_q',
          op: 'delete',
        },
      ]);
      expect(reconcileB.ok).toBe(true);
      expect(await bundleB.stores.mail.readMessageDetail('msg_teardown_q')).toBeNull();
    } finally {
      holdATx.resolve();
      alphaPrefetchGate.resolve(jsonResponse({ items: [] }));
      betaPrefetchGate.resolve(jsonResponse({ items: [] }));
      await bundleA.env.cleanup();
      await bundleB.env.cleanup();
    }
  });

  it('wires registerSessionTeardown drain, backgroundApiClient, getPreferences, and onBackgroundError into stores.mail inside createMobileAppStores (#1788)', async () => {
    const backgroundPaths: string[] = [];
    const backgroundErrors: unknown[] = [];
    const slowPrefetchEntered = createDeferred<void>();
    const releaseSlowPrefetch = createDeferred<Response>();
    let holdAccountsPrefetch = false;

    const handleMailRequest = (
      input: RequestInfo | URL,
      recordPath?: (pathname: string) => void,
    ): Promise<Response> => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      recordPath?.(url.pathname);
      if (url.pathname === '/api/v1/mail/accounts') {
        if (holdAccountsPrefetch) {
          slowPrefetchEntered.resolve();
          // Deliberately ignore AbortSignal so teardown MUST await `stores.mail`'s
          // registered `registerSessionTeardown` drain callback before `storage:close`.
          return releaseSlowPrefetch.promise;
        }
        return Promise.resolve(jsonResponse({ items: [] }));
      }
      if (url.pathname === '/api/v1/mail/folders') {
        return Promise.resolve(jsonResponse({ items: [] }));
      }
      if (url.pathname === '/api/v1/mail/views') {
        return Promise.resolve(jsonResponse({ items: [] }));
      }
      if (url.pathname === '/api/v1/mail/follow-ups/counts') {
        return Promise.resolve(jsonResponse({ due_count: 0, waiting_count: 0 }));
      }
      if (url.pathname === '/api/v1/mail/snoozes/counts') {
        return Promise.resolve(jsonResponse({ conversation_count: 0, message_count: 0 }));
      }
      if (url.pathname === '/api/v1/mail/vips') {
        return Promise.resolve(jsonResponse({ items: [], resolved_emails: [] }));
      }
      if (url.pathname === '/api/v1/mail/follow-ups') {
        return Promise.resolve(
          jsonResponse({ due: [], due_count: 0, waiting: [], waiting_count: 0 }),
        );
      }
      if (url.pathname === '/api/v1/mail/drafts/view') {
        return Promise.resolve(
          jsonResponse({ items: [], has_more: false, next_cursor: null, total_count: 0 }),
        );
      }
      if (url.pathname === '/api/v1/mail/scheduled') {
        return Promise.resolve(
          jsonResponse({ items: [], has_more: false, next_cursor: null, total_count: 0 }),
        );
      }
      if (url.pathname === '/api/v1/mail/outbox') {
        return Promise.resolve(jsonResponse({ items: [] }));
      }
      if (url.pathname === '/api/v1/mail/messages') {
        return Promise.resolve(jsonResponse({ items: [], has_more: false, next_cursor: null }));
      }
      if (url.pathname === '/api/v1/mail/conversations') {
        return Promise.resolve(jsonResponse({ items: [], has_more: false, next_cursor: null }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    };

    const env = await createStoreCoreTestContext({
      scope: {
        instanceUrl: 'https://alpha.example.test',
        familyId: 'fam_alpha',
        userId: 'usr_alpha',
      },
      preferences: {
        mail_conversation_grouping: false,
      },
      fetchImpl: (input) => handleMailRequest(input, (pathname) => backgroundPaths.push(pathname)),
    });

    const fgGetSpy = jest.spyOn(env.ctx.apiClient, 'GET');
    const bgGetSpy = jest.spyOn(env.ctx.backgroundApiClient, 'GET');
    const stores = createMobileAppStores(env.ctx, {
      onBackgroundError: (error) => {
        backgroundErrors.push(error);
      },
    });

    try {
      // 1. `backgroundApiClient` + `getPreferences` wiring:
      //    `prefetchBackground` uses `backgroundApiClient` (never foreground `apiClient`) and
      //    honors `mail_conversation_grouping: false` by querying flat `/api/v1/mail/messages`
      //    instead of grouped `/api/v1/mail/conversations`.
      const prefetchRes = await stores.mail.prefetchBackground({ budget: 'short' });
      expect(prefetchRes.aborted).toBe(false);
      expect(bgGetSpy).toHaveBeenCalled();
      expect(fgGetSpy).not.toHaveBeenCalled();
      expect(backgroundPaths).toContain('/api/v1/mail/messages');
      expect(backgroundPaths).not.toContain('/api/v1/mail/conversations');

      // 2. `onBackgroundError` wiring: a non-disk-full SQLite cache write error during a
      //    Mail store fetch is forwarded to `onBackgroundError`.
      const transientErr = Object.assign(new Error('SQLITE_IOERR: transient disk error'), {
        code: 'SQLITE_IOERR',
      });
      env.sqlite.failNextTransaction(transientErr);
      const fetchRes = await stores.mail.fetchAccounts();
      expect(fetchRes.cacheWrite.status).toBe('failed');
      expect(backgroundErrors).toContain(transientErr);

      // 3. `registerSessionTeardown` drain wiring: `runSessionTeardown()` MUST block before
      //    `teardown:done` and `storage:close` until an active Mail background run settles,
      //    even when the underlying fetch ignores `AbortSignal` until later.
      holdAccountsPrefetch = true;
      let slowPrefetchSettled = false;
      const slowPrefetchPromise = stores.mail
        .prefetchBackground({ budget: 'short' })
        .then((res) => {
          slowPrefetchSettled = true;
          return res;
        });
      await slowPrefetchEntered.promise;

      const teardownPromise = env.runSessionTeardown();
      await flushMicrotasks(20);
      expect(slowPrefetchSettled).toBe(false);
      expect(env.events).toEqual(['teardown:start']);

      releaseSlowPrefetch.resolve(jsonResponse({ items: [] }));
      await teardownPromise;
      const slowRes = await slowPrefetchPromise;
      expect(slowPrefetchSettled).toBe(true);
      expect(slowRes.aborted).toBe(true);
      expect(env.events).toEqual(['teardown:start', 'teardown:done', 'storage:close']);
    } finally {
      fgGetSpy.mockRestore();
      bgGetSpy.mockRestore();
      releaseSlowPrefetch.resolve(jsonResponse({ items: [] }));
      await env.cleanup();
    }
  });
});
