import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { components, OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import {
  createDiskFullGuard,
  openCacheDatabase,
  serializeCacheFtsWrite,
  type CacheStore,
  type DurableNotesStagingStore,
} from '../storage';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import {
  createCalendarReadThroughStore,
  createDriveReadThroughStore,
  createNotesReadThroughStore,
  createStoreCoreBundle,
  createTasksReadThroughStore,
  upsertDriveSearchItemsTx,
  type CalendarReadThroughStore,
  type DriveReadThroughStore,
  type NotesReadThroughStore,
  type TasksReadThroughStore,
} from '../stores';
import { resetComposerBus, subscribeComposerRequests, type ComposerSeed } from './composer-bus';
import {
  BUILT_LINK_APPS,
  buildOutpostOpenUrl,
  closeAllOverlayDetails,
  getOverlayDetailStack,
  isBuiltLinkApp,
  isBuiltLinkTargetKind,
  normalizeInstanceOrigin,
  openInAppLink,
  parseOutpostLink,
  parseWorkspacePath,
  popOverlayDetail,
  resetLinkRouter,
  resolveCalendarEventOverlayTarget,
  resolveDriveOverlayTarget,
  resolveNoteOverlayTarget,
  resolvePushTargetFields,
  resolveTaskOverlayTarget,
  updateOverlayDetailStatus,
  validateLinkInstanceOrigin,
  type WorkspaceLinkTarget,
} from './link-router';

describe('in-app link-router parser & dispatcher', () => {
  afterEach(() => {
    resetLinkRouter();
    resetComposerBus();
  });

  it('parses canonical com.tumbleweedlabs.outpost://open?path=... and .dev deep links and round-trips cleanly', () => {
    const emailThread = parseOutpostLink(
      'com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_42',
    );
    expect(emailThread).toEqual({
      type: 'workspace-item',
      built: true,
      rawUrl: 'com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_42',
      target: {
        kind: 'email-thread',
        appId: 'email',
        id: 'thr_42',
        canonicalPath: '/mail/threads/thr_42',
      },
    });
    if (emailThread?.type === 'workspace-item') {
      expect(buildOutpostOpenUrl(emailThread.target)).toBe(
        'com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_42',
      );
    }

    const devEmailMsg = parseOutpostLink(
      'com.tumbleweedlabs.outpost.dev://open?path=%2Fmail%2Fmessages%2Fmsg_99%3Fmid%3Dabc%2540example.test%26account_id%3Dacc_1',
    );
    expect(devEmailMsg).toEqual({
      type: 'workspace-item',
      built: true,
      rawUrl:
        'com.tumbleweedlabs.outpost.dev://open?path=%2Fmail%2Fmessages%2Fmsg_99%3Fmid%3Dabc%2540example.test%26account_id%3Dacc_1',
      target: {
        kind: 'email-message',
        appId: 'email',
        id: 'msg_99',
        messageIdHeader: 'abc@example.test',
        accountId: 'acc_1',
        canonicalPath: '/mail/messages/msg_99?mid=abc%40example.test&account_id=acc_1',
      },
    });

    const contact = parseOutpostLink(
      'com.tumbleweedlabs.outpost://open?path=%2Fcontacts%2Fcnt_77%3Faddress_book_id%3Dab_2',
    );
    expect(contact).toEqual({
      type: 'workspace-item',
      built: true,
      rawUrl:
        'com.tumbleweedlabs.outpost://open?path=%2Fcontacts%2Fcnt_77%3Faddress_book_id%3Dab_2',
      target: {
        kind: 'contact',
        appId: 'contacts',
        id: 'cnt_77',
        addressBookId: 'ab_2',
        canonicalPath: '/contacts/cnt_77?address_book_id=ab_2',
      },
    });
  });

  it('promotes all six Apps (including Notes and Drive) into BUILT_LINK_APPS and parses Note, Drive file, and Drive folder links', () => {
    expect(BUILT_LINK_APPS).toEqual(['email', 'contacts', 'calendar', 'tasks', 'notes', 'drive']);
    expect(isBuiltLinkApp('email')).toBe(true);
    expect(isBuiltLinkApp('contacts')).toBe(true);
    expect(isBuiltLinkApp('calendar')).toBe(true);
    expect(isBuiltLinkApp('tasks')).toBe(true);
    expect(isBuiltLinkApp('notes')).toBe(true);
    expect(isBuiltLinkApp('drive')).toBe(true);

    expect(isBuiltLinkTargetKind('email-thread')).toBe(true);
    expect(isBuiltLinkTargetKind('email-message')).toBe(true);
    expect(isBuiltLinkTargetKind('contact')).toBe(true);
    expect(isBuiltLinkTargetKind('calendar-event')).toBe(true);
    expect(isBuiltLinkTargetKind('task')).toBe(true);
    expect(isBuiltLinkTargetKind('note')).toBe(true);
    expect(isBuiltLinkTargetKind('drive-file')).toBe(true);

    const contactItem = parseOutpostLink('outpost-item://contact/cnt_42', { label: 'Alice Chen' });
    expect(contactItem).toMatchObject({
      type: 'workspace-item',
      built: true,
      target: {
        kind: 'contact',
        appId: 'contacts',
        id: 'cnt_42',
        label: 'Alice Chen',
      },
    });

    const builtCases = [
      { uri: 'outpost-item://task/T-01', kind: 'task', appId: 'tasks', id: 'T-01' },
      { uri: 'outpost-item://task/tsk_42', kind: 'task', appId: 'tasks', id: 'tsk_42' },
      {
        uri: 'outpost-item://event/evt_12?uid=standup%40example.test&occ=2026-12-19T09%3A00%3A00Z&date=2026-12-19',
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_12',
        uid: 'standup@example.test',
        occurrence: '2026-12-19T09:00:00Z',
        date: '2026-12-19',
      },
      {
        uri: 'outpost-item://calendar_event/evt_88?uid=moved%40example.test&date=2026-12-20',
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_88',
        uid: 'moved@example.test',
        date: '2026-12-20',
      },
      {
        uri: 'com.tumbleweedlabs.outpost://open?path=%2Ftasks%2FT-99',
        kind: 'task',
        appId: 'tasks',
        id: 'T-99',
      },
      {
        uri: '/calendar/events/evt_55?uid=design%40example.test&recurrence_id=2026-12-21T14%3A00%3A00Z&date=2026-12-21',
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_55',
        uid: 'design@example.test',
        occurrence: '2026-12-21T14:00:00Z',
        date: '2026-12-21',
      },
      { uri: 'outpost-item://note/note_8', kind: 'note', appId: 'notes', id: 'note_8' },
      { uri: 'outpost-item://file/drv_5', kind: 'drive-file', appId: 'drive', id: 'drv_5' },
      {
        uri: 'outpost-item://folder/fld_9',
        kind: 'drive-file',
        appId: 'drive',
        id: 'fld_9',
        isFolder: true,
      },
      { uri: '/notes/note_19', kind: 'note', appId: 'notes', id: 'note_19' },
      { uri: '/drive/files/file_33', kind: 'drive-file', appId: 'drive', id: 'file_33' },
      {
        uri: '/drive/folders/fld_44',
        kind: 'drive-file',
        appId: 'drive',
        id: 'fld_44',
        isFolder: true,
      },
    ] as const;

    for (const tc of builtCases) {
      const parsed = parseOutpostLink(tc.uri);
      expect(parsed).toMatchObject({
        type: 'workspace-item',
        built: true,
        target: {
          kind: tc.kind,
          appId: tc.appId,
          id: tc.id,
          ...('uid' in tc ? { uid: tc.uid } : {}),
          ...('occurrence' in tc ? { occurrence: tc.occurrence } : {}),
          ...('date' in tc ? { date: tc.date } : {}),
          ...('isFolder' in tc ? { isFolder: tc.isFolder } : {}),
        },
      });
    }
  });

  it('rejects dangerous and unknown schemes safely without throwing', () => {
    for (const bad of [
      '',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'https://evil.example.test/phish',
      'com.tumbleweedlabs.outpost://open',
      'com.tumbleweedlabs.outpost://open?path=%2Funknown%2F123',
      'outpost-item://unknown/123',
      'outpost-item://contact/',
    ]) {
      expect(parseOutpostLink(bad)).toBeNull();
      expect(openInAppLink(bad)).toEqual({ handled: false, reason: 'invalid_link' });
    }
  });

  it('dispatches mailto: links directly to composer-bus without pushing an overlay', () => {
    const seeds: ComposerSeed[] = [];
    const unsubscribe = subscribeComposerRequests((req) => seeds.push(req.seed));

    const result = openInAppLink('mailto:team@example.test?subject=Hello');
    expect(result).toMatchObject({
      handled: true,
      action: 'composer',
      seed: {
        mode: 'new',
        to: [{ email: 'team@example.test' }],
        subject: 'Hello',
        source: 'mailto',
      },
    });
    expect(seeds).toHaveLength(1);
    expect(getOverlayDetailStack()).toHaveLength(0);

    unsubscribe();
  });

  it('stacks nested built item links across all six Apps (Email, Contact, Calendar, Task, Note, Drive), supports graceful status updates, and unwinds one at a time', () => {
    const first = openInAppLink('com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_1');
    expect(first.handled).toBe(true);
    expect(getOverlayDetailStack()).toHaveLength(1);

    const second = openInAppLink('outpost-item://contact/cnt_2', { label: 'Maya Lin' });
    expect(second.handled).toBe(true);
    expect(getOverlayDetailStack()).toHaveLength(2);

    const third = openInAppLink(
      'outpost-item://event/evt_7?uid=sync%40example.test&date=2026-12-20',
      {
        label: 'Weekly Sync',
      },
    );
    expect(third.handled).toBe(true);
    expect(getOverlayDetailStack()).toHaveLength(3);

    const fourth = openInAppLink('outpost-item://task/T-05', { label: 'Ship Wave 3' });
    expect(fourth.handled).toBe(true);
    expect(getOverlayDetailStack()).toHaveLength(4);

    const fifth = openInAppLink('outpost-item://note/note_8', { label: 'Release notes' });
    expect(fifth).toMatchObject({
      handled: true,
      action: 'overlay',
      entry: { target: { kind: 'note', appId: 'notes', id: 'note_8', label: 'Release notes' } },
    });

    const sixth = openInAppLink('outpost-item://file/drv_5', { label: 'Spec.pdf' });
    expect(sixth).toMatchObject({
      handled: true,
      action: 'overlay',
      entry: { target: { kind: 'drive-file', appId: 'drive', id: 'drv_5', label: 'Spec.pdf' } },
    });
    expect(getOverlayDetailStack()).toHaveLength(6);

    // Update top entry status gracefully (e.g. moved / trashed / deleted / offline).
    const topId = getOverlayDetailStack()[5]!.entryId;
    updateOverlayDetailStatus(topId, {
      status: 'trashed',
      message: 'This file is in Trash.',
      toastMessage: 'This file is in Trash.',
      trashView: 'drive',
    });
    expect(getOverlayDetailStack()[5]?.status).toBe('trashed');
    expect(getOverlayDetailStack()[5]?.statusMessage).toBe('This file is in Trash.');
    expect(getOverlayDetailStack()[5]?.toastMessage).toBe('This file is in Trash.');
    expect(getOverlayDetailStack()[5]?.trashView).toBe('drive');

    // Unwind one at a time: Drive -> Note -> Task -> Calendar event -> Contact -> Email.
    expect(popOverlayDetail()?.target.id).toBe('drv_5');
    expect(popOverlayDetail()?.target.id).toBe('note_8');
    expect(popOverlayDetail()?.target.id).toBe('T-05');
    expect(popOverlayDetail()?.target.id).toBe('evt_7');
    expect(popOverlayDetail()?.target.id).toBe('cnt_2');
    expect(getOverlayDetailStack()).toHaveLength(1);
    expect(getOverlayDetailStack()[0]?.target.id).toBe('thr_1');

    const poppedFirst = popOverlayDetail();
    expect(poppedFirst?.target.id).toBe('thr_1');
    expect(getOverlayDetailStack()).toHaveLength(0);

    // closeAll clears multi-item stack cleanly.
    openInAppLink('/notes/note_a');
    openInAppLink('/drive/files/drv_b');
    expect(getOverlayDetailStack()).toHaveLength(2);
    closeAllOverlayDetails();
    expect(getOverlayDetailStack()).toHaveLength(0);
  });

  it('resolves all four server push detail query routes via parseWorkspacePath and parseOutpostLink', () => {
    // 1. /mail?message=... (thread vs flat message)
    expect(parseWorkspacePath('/mail?message=thr_123')).toEqual({
      kind: 'email-thread',
      appId: 'email',
      id: 'thr_123',
      canonicalPath: '/mail/threads/thr_123',
    });
    expect(parseWorkspacePath('/mail?message=msg_456&account_id=acc_1')).toEqual({
      kind: 'email-message',
      appId: 'email',
      id: 'msg_456',
      accountId: 'acc_1',
      canonicalPath: '/mail/messages/msg_456?account_id=acc_1',
    });

    // 2. /mail?view=follow_ups&message=...
    expect(parseWorkspacePath('/mail?view=follow_ups&message=thr_789')).toEqual({
      kind: 'email-thread',
      appId: 'email',
      id: 'thr_789',
      view: 'follow_ups',
      canonicalPath: '/mail/threads/thr_789',
    });
    expect(parseWorkspacePath('/mail?view=follow_ups&message=msg_789')).toEqual({
      kind: 'email-message',
      appId: 'email',
      id: 'msg_789',
      view: 'follow_ups',
      canonicalPath: '/mail/messages/msg_789',
    });

    // 3. /calendar?view=agenda&event=...&occurrence=... (exact webpush.go URL shape)
    expect(
      parseWorkspacePath(
        '/calendar?date=2026-12-20&event=evt_42&occurrence=2026-12-20T10%3A00%3A00Z&view=agenda',
      ),
    ).toEqual({
      kind: 'calendar-event',
      appId: 'calendar',
      id: 'evt_42',
      occurrence: '2026-12-20T10:00:00Z',
      date: '2026-12-20',
      canonicalPath: '/calendar/events/evt_42?occ=2026-12-20T10%3A00%3A00Z&date=2026-12-20',
    });
    expect(parseWorkspacePath('/calendar?view=agenda&event=evt_single')).toEqual({
      kind: 'calendar-event',
      appId: 'calendar',
      id: 'evt_single',
      canonicalPath: '/calendar/events/evt_single',
    });

    // 4. /tasks/<ref>
    expect(parseWorkspacePath('/tasks/T-42')).toEqual({
      kind: 'task',
      appId: 'tasks',
      id: 'T-42',
      canonicalPath: '/tasks/T-42',
    });
    expect(parseWorkspacePath('/tasks/tsk_0195')).toEqual({
      kind: 'task',
      appId: 'tasks',
      id: 'tsk_0195',
      canonicalPath: '/tasks/tsk_0195',
    });

    // Deep-link wrapper and direct parseOutpostLink parity
    expect(
      parseOutpostLink(
        'com.tumbleweedlabs.outpost://open?path=%2Fmail%3Fview%3Dfollow_ups%26message%3Dthr_55',
      ),
    ).toMatchObject({
      type: 'workspace-item',
      built: true,
      target: {
        kind: 'email-thread',
        appId: 'email',
        id: 'thr_55',
        view: 'follow_ups',
      },
    });
    expect(
      parseOutpostLink('/calendar?view=agenda&event=evt_9&occurrence=2026-12-21T15%3A00%3A00Z'),
    ).toMatchObject({
      type: 'workspace-item',
      built: true,
      target: {
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_9',
        occurrence: '2026-12-21T15:00:00Z',
      },
    });

    // Missing/empty query targets stay safely null
    for (const invalid of [
      '/mail',
      '/mail?message=',
      '/mail?view=follow_ups',
      '/calendar',
      '/calendar?view=agenda',
      '/calendar?view=agenda&event=',
      '/tasks/',
    ]) {
      expect(parseWorkspacePath(invalid)).toBeNull();
    }
  });

  it('resolves structured target_kind/target_id/occurrence push fields alongside and independently of URLs', () => {
    // Exact server PushNotificationDetail target_kind values override prefix heuristics
    expect(
      resolvePushTargetFields({
        url: '/mail?message=opaque_conv_id',
        target_kind: 'mail_thread',
        target_id: 'opaque_conv_id',
        label: 'Alice Chen',
      }),
    ).toEqual({
      kind: 'email-thread',
      appId: 'email',
      id: 'opaque_conv_id',
      label: 'Alice Chen',
      canonicalPath: '/mail/threads/opaque_conv_id',
    });

    expect(
      resolvePushTargetFields({
        url: '/mail?message=msg_101',
        target_kind: 'mail_message',
        target_id: 'msg_101',
      }),
    ).toEqual({
      kind: 'email-message',
      appId: 'email',
      id: 'msg_101',
      canonicalPath: '/mail/messages/msg_101',
    });

    // Follow-up with thread/message preserves follow_ups view
    expect(
      resolvePushTargetFields({
        url: '/mail?view=follow_ups&message=thr_202',
        event_type: 'mail_followup',
        target_kind: 'mail_thread',
        target_id: 'thr_202',
      }),
    ).toEqual({
      kind: 'email-thread',
      appId: 'email',
      id: 'thr_202',
      view: 'follow_ups',
      canonicalPath: '/mail/threads/thr_202',
    });

    // Coarse outpost-push targetKind values (mail, mail_followup, calendar, task)
    expect(
      resolvePushTargetFields({
        targetKind: 'mail',
        targetId: 'thr_coarse',
      }),
    ).toEqual({
      kind: 'email-thread',
      appId: 'email',
      id: 'thr_coarse',
      canonicalPath: '/mail/threads/thr_coarse',
    });
    expect(
      resolvePushTargetFields({
        targetKind: 'mail_followup',
        targetId: 'msg_sent_1',
      }),
    ).toEqual({
      kind: 'email-message',
      appId: 'email',
      id: 'msg_sent_1',
      view: 'follow_ups',
      canonicalPath: '/mail/messages/msg_sent_1',
    });
    // Follow-up referencing only mfu_ (no thread or sent message) returns null so caller lands in follow_ups view
    expect(
      resolvePushTargetFields({
        url: '/mail?view=follow_ups',
        event_type: 'mail_followup',
        target_kind: 'mail_followup',
        target_id: 'mfu_only_1',
      }),
    ).toBeNull();

    // Calendar structured fields inherit date from URL and apply structured occurrence
    expect(
      resolvePushTargetFields({
        url: '/calendar?date=2026-12-20&view=agenda&event=evt_55',
        target_kind: 'calendar_event',
        target_id: 'evt_55',
        occurrence: '2026-12-20T10:00:00Z',
      }),
    ).toEqual({
      kind: 'calendar-event',
      appId: 'calendar',
      id: 'evt_55',
      occurrence: '2026-12-20T10:00:00Z',
      date: '2026-12-20',
      canonicalPath: '/calendar/events/evt_55?occ=2026-12-20T10%3A00%3A00Z&date=2026-12-20',
    });

    // Task prefers canonical target_id over human ref when both are supplied
    expect(
      resolvePushTargetFields({
        url: '/tasks/T-42',
        target_kind: 'task',
        target_id: 'tsk_88',
      }),
    ).toEqual({
      kind: 'task',
      appId: 'tasks',
      id: 'tsk_88',
      canonicalPath: '/tasks/tsk_88',
    });

    // parseWorkspacePath also accepts structured push options directly
    expect(
      parseWorkspacePath('/calendar?view=agenda', {
        target_kind: 'calendar_event',
        target_id: 'evt_77',
        occurrence: '2026-12-24T09:00:00Z',
        date: '2026-12-24',
      }),
    ).toEqual({
      kind: 'calendar-event',
      appId: 'calendar',
      id: 'evt_77',
      occurrence: '2026-12-24T09:00:00Z',
      date: '2026-12-24',
      canonicalPath: '/calendar/events/evt_77?occ=2026-12-24T09%3A00%3A00Z&date=2026-12-24',
    });

    // Unknown or invalid structured inputs return null safely
    expect(
      resolvePushTargetFields({
        target_kind: 'unknown_kind',
        target_id: 'id_1',
      }),
    ).toBeNull();
    expect(
      resolvePushTargetFields({
        target_kind: 'task',
        target_id: 'bad id with spaces',
      }),
    ).toBeNull();
  });
});

type CalendarEventDocument = components['schemas']['CalendarEventDocument'];
type TaskResource = components['schemas']['TaskResource'];

function makeEventDoc(overrides: Partial<CalendarEventDocument> = {}): CalendarEventDocument {
  return {
    id: 'evt_1',
    calendar_id: 'cal_work',
    summary: 'Design Review',
    start: '2026-12-20T10:00:00Z',
    end: '2026-12-20T11:00:00Z',
    wall_start: '2026-12-20T10:00:00',
    wall_end: '2026-12-20T11:00:00',
    timezone: 'UTC',
    availability: 'busy',
    editable_start: true,
    recurring: false,
    etag: '"ev1"',
    icalendar: '',
    alarm_offsets: null,
    other_alarms: 0,
    attendees: null,
    can_counter: false,
    ...overrides,
  };
}

function makeTaskResource(overrides: Partial<TaskResource> = {}): TaskResource {
  return {
    id: 'tsk_12',
    task_number: 12,
    ref: 'T-12',
    column_id: 'col_inbox',
    title: 'Prepare launch checklist',
    description: 'Check every item before release.',
    priority: 'high',
    position: '100',
    has_recurrence: false,
    created_at: '2026-12-18T08:00:00Z',
    updated_at: '2026-12-19T08:00:00Z',
    version: 1,
    etag: '"t1"',
    ...overrides,
  };
}

function createFakeApiClient(handlers: {
  readonly get?: (path: string, init?: unknown) => Promise<unknown>;
  readonly post?: (path: string, init?: unknown) => Promise<unknown>;
}): OutpostApiClient {
  return {
    GET: jest.fn((p: string, init?: unknown) =>
      handlers.get
        ? handlers.get(p, init)
        : Promise.resolve({
            response: { status: 404 },
            error: { status: 404, detail: 'Not found' },
          }),
    ),
    POST: jest.fn((p: string, init?: unknown) =>
      handlers.post
        ? handlers.post(p, init)
        : Promise.resolve({
            response: { status: 404 },
            error: { status: 404, detail: 'Not found' },
          }),
    ),
  } as unknown as OutpostApiClient;
}

function createTestTasksStore(
  cache: CacheStore,
  apiClient: OutpostApiClient,
): { readonly tasksStore: TasksReadThroughStore; readonly drain: () => Promise<void> } {
  const core = createStoreCoreBundle({
    storage: { cache },
    createDiskFullGuard,
    registerSessionTeardown: () => () => undefined,
  });
  const tasksStore = createTasksReadThroughStore({
    core,
    apiClient,
    backgroundApiClient: apiClient,
  });
  return { tasksStore, drain: () => core.queue.drain() };
}

function createTestDriveStore(
  cache: CacheStore,
  apiClient: OutpostApiClient,
): { readonly driveStore: DriveReadThroughStore; readonly drain: () => Promise<void> } {
  const core = createStoreCoreBundle({
    storage: { cache },
    createDiskFullGuard,
    registerSessionTeardown: () => () => undefined,
  });
  const driveStore = createDriveReadThroughStore({
    core,
    apiClient,
    backgroundApiClient: apiClient,
  });
  return { driveStore, drain: () => core.queue.drain() };
}

function createTestNotesStore(
  cache: CacheStore,
  apiClient: OutpostApiClient,
): { readonly notesStore: NotesReadThroughStore; readonly drain: () => Promise<void> } {
  const core = createStoreCoreBundle({
    storage: { cache },
    createDiskFullGuard,
    registerSessionTeardown: () => () => undefined,
  });
  const notesStore = createNotesReadThroughStore({
    core,
    apiClient,
    backgroundApiClient: apiClient,
  });
  return { notesStore, drain: () => core.queue.drain() };
}

function createTestCalendarStore(
  cache: CacheStore,
  apiClient: OutpostApiClient,
): { readonly calendarStore: CalendarReadThroughStore; readonly drain: () => Promise<void> } {
  const core = createStoreCoreBundle({
    storage: { cache },
    createDiskFullGuard,
    registerSessionTeardown: () => () => undefined,
  });
  const calendarStore = createCalendarReadThroughStore({
    core,
    apiClient,
    backgroundApiClient: apiClient,
  });
  return { calendarStore, drain: () => core.queue.drain() };
}

describe('web-parity Calendar event & Task overlay target resolution', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-link-router-'));
  });

  afterEach(async () => {
    resetLinkRouter();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('heals moved Calendar events via iCalendar UID when direct event ID returns 404', async () => {
    const healedDoc = makeEventDoc({
      id: 'evt_healed',
      calendar_id: 'cal_personal',
      summary: 'Weekly Standup',
      start: '2026-12-21T09:00:00Z',
      end: '2026-12-21T09:30:00Z',
    });

    const apiClient = createFakeApiClient({
      get: async (routePath, init) => {
        const eventId = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
        if (routePath === '/api/v1/calendar/events/{id}' && eventId === 'evt_old') {
          return {
            response: { status: 404, ok: false },
            error: { status: 404, code: 'not_found', detail: 'Not found' },
          };
        }
        if (routePath === '/api/v1/calendar/events/{id}' && eventId === 'evt_healed') {
          return {
            response: { status: 200, ok: true },
            data: healedDoc,
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
      post: async (routePath, init) => {
        if (routePath === '/api/v1/notes/resolve-item-link') {
          const body = (init as { body?: Record<string, unknown> })?.body;
          expect(body).toEqual({
            kind: 'event',
            target_id: 'evt_old',
            fallback_key: 'standup@example.test',
            recurrence_id: '2026-12-21T09:00:00Z',
            date: '2026-12-21',
          });
          return {
            response: { status: 200, ok: true },
            data: {
              status: 'live',
              kind: 'event',
              target_id: 'evt_healed',
              title: 'Weekly Standup',
              canonical_uri:
                'outpost-item://event/evt_healed?uid=standup%40example.test&occ=2026-12-21T09%3A00%3A00Z&date=2026-12-21',
              calendar_id: 'cal_personal',
              uid: 'standup@example.test',
              date: '2026-12-21',
              recurrence_id: '2026-12-21T09:00:00Z',
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    const target: WorkspaceLinkTarget = {
      kind: 'calendar-event',
      appId: 'calendar',
      id: 'evt_old',
      uid: 'standup@example.test',
      occurrence: '2026-12-21T09:00:00Z',
      date: '2026-12-21',
      label: 'Weekly Standup',
      canonicalPath:
        '/calendar/events/evt_old?uid=standup%40example.test&occ=2026-12-21T09%3A00%3A00Z&date=2026-12-21',
    };

    const resolved = await resolveCalendarEventOverlayTarget({
      target,
      apiClient,
      isOffline: false,
    });

    expect(resolved.kind).toBe('healed');
    if (resolved.kind === 'healed') {
      expect(resolved.previousId).toBe('evt_old');
      expect(resolved.document.id).toBe('evt_healed');
      expect(resolved.resolvedTarget.id).toBe('evt_healed');
      expect(resolved.resolvedTarget.calendarId).toBe('cal_personal');
      expect(resolved.resolvedTarget.date).toBe('2026-12-21');
    }
  });

  it('detects trashed Calendar events via Calendar Trash and permanently deleted Calendar events', async () => {
    const apiClientTrash = createFakeApiClient({
      get: async (routePath) => {
        if (routePath === '/api/v1/calendar/trash') {
          return {
            response: { status: 200, ok: true },
            data: {
              items: [
                {
                  id: 'evt_trashed',
                  calendar_id: 'cal_work',
                  calendar_name: 'Work',
                  calendar_color: '#3b82f6',
                  summary: 'Cancelled Offsite',
                  starts_at: '2026-12-22T10:00:00Z',
                  deleted_at: '2026-12-19T12:00:00Z',
                },
              ],
              has_more: false,
              next_cursor: null,
              retention_days: 30,
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
      post: async (routePath) => {
        if (routePath === '/api/v1/notes/resolve-item-link') {
          return {
            response: { status: 200, ok: true },
            data: {
              status: 'deleted',
              kind: 'event',
              target_id: 'evt_trashed',
              title: '',
              canonical_uri: 'outpost-item://event/evt_trashed',
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    const trashedRes = await resolveCalendarEventOverlayTarget({
      target: {
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_trashed',
        label: 'Cancelled Offsite',
        canonicalPath: '/calendar/events/evt_trashed',
      },
      apiClient: apiClientTrash,
      isOffline: false,
    });
    expect(trashedRes).toMatchObject({
      kind: 'trashed',
      trashView: 'calendar',
      trashTitle: 'Cancelled Offsite',
      message: 'This event is in Trash.',
    });

    const apiClientDeleted = createFakeApiClient({
      get: async (routePath) => {
        if (routePath === '/api/v1/calendar/trash') {
          return {
            response: { status: 200, ok: true },
            data: { items: [], has_more: false, next_cursor: null, retention_days: 30 },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
      post: async (routePath) => {
        if (routePath === '/api/v1/notes/resolve-item-link') {
          return {
            response: { status: 200, ok: true },
            data: {
              status: 'deleted',
              kind: 'event',
              target_id: 'evt_gone',
              title: '',
              canonical_uri: 'outpost-item://event/evt_gone',
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    const deletedRes = await resolveCalendarEventOverlayTarget({
      target: {
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_gone',
        label: 'Removed Meeting',
        canonicalPath: '/calendar/events/evt_gone',
      },
      apiClient: apiClientDeleted,
      isOffline: false,
    });
    expect(deletedRes).toMatchObject({
      kind: 'deleted',
      message: 'This event was deleted.',
    });
  });

  it('serves cached Calendar events offline from TanStack Query cache or cache.db FTS5, else reports "Can\'t open this offline"', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const cachedDoc = makeEventDoc({ id: 'evt_qcache', summary: 'Cached Query Event' });
    queryClient.setQueryData(['calendar', 'event', 'evt_qcache', ''], cachedDoc);

    const fromQuery = await resolveCalendarEventOverlayTarget({
      target: {
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_qcache',
        canonicalPath: '/calendar/events/evt_qcache',
      },
      queryClient,
      isOffline: true,
    });
    expect(fromQuery).toMatchObject({
      kind: 'cached-offline',
      document: { id: 'evt_qcache', summary: 'Cached Query Event' },
    });

    // Now test stores.calendar offline fallback (full cached event + search-index fallback)
    const driver = createNodeSqliteDriver();
    const opened = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver,
    });
    const offlineApi = createFakeApiClient({});
    const { calendarStore, drain } = createTestCalendarStore(opened.store, offlineApi);
    try {
      await calendarStore.upsertCachedEventDocuments(
        [
          makeEventDoc({
            id: 'evt_fts',
            calendar_id: 'cal_work',
            summary: 'Offline Indexed Sync',
            location: 'Room 4B',
            description: 'Cached notes',
            attendees: ['maya@example.test'],
            start: '2026-12-23T15:00:00Z',
            end: '2026-12-23T16:00:00Z',
            wall_start: '2026-12-23T15:00:00',
            wall_end: '2026-12-23T16:00:00',
            timezone: 'UTC',
            recurring: false,
            etag: '"fts1"',
          }),
        ],
        { calendarNameById: { cal_work: 'Work' } },
      );
      // Remove the full cached-event row so this assertion explicitly exercises search-index fallback.
      await opened.store.withDatabase(async (db) => {
        await db.run('DELETE FROM calendar_cached_events WHERE event_id = ?', ['evt_fts']);
      });

      const fromFts = await resolveCalendarEventOverlayTarget({
        target: {
          kind: 'calendar-event',
          appId: 'calendar',
          id: 'evt_fts',
          canonicalPath: '/calendar/events/evt_fts',
        },
        queryClient,
        calendarStore,
        isOffline: true,
      });
      expect(fromFts.kind).toBe('cached-offline');
      if (fromFts.kind === 'cached-offline') {
        expect(fromFts.document.id).toBe('evt_fts');
        expect(fromFts.document.summary).toBe('Offline Indexed Sync');
        expect(fromFts.document.location).toBe('Room 4B');
        expect(fromFts.document.attendees).toEqual(['maya@example.test']);
      }

      const missingOffline = await resolveCalendarEventOverlayTarget({
        target: {
          kind: 'calendar-event',
          appId: 'calendar',
          id: 'evt_uncached',
          canonicalPath: '/calendar/events/evt_uncached',
        },
        queryClient,
        calendarStore,
        isOffline: true,
      });
      expect(missingOffline).toEqual({
        kind: 'offline-unavailable',
        message: "Can't open this offline",
      });
    } finally {
      queryClient.clear();
      await drain();
      await opened.store.close();
    }
  });

  it('fetches live Calendar events via stores.calendar.fetchEventDetail (non-blocking cache write) and falls back cleanly to apiClient when calendarStore is null', async () => {
    const liveDoc = makeEventDoc({
      id: 'evt_store_live',
      summary: 'Store Live Sync',
      description: 'Fetched through stores.calendar',
    });
    const apiClient = createFakeApiClient({
      get: async (routePath, init) => {
        const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
        if (routePath === '/api/v1/calendar/events/{id}' && id === 'evt_store_live') {
          return { response: { status: 200, ok: true }, data: liveDoc };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    const opened = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-cal-store.db'),
      driver: createNodeSqliteDriver(),
    });
    const { calendarStore, drain } = createTestCalendarStore(opened.store, apiClient);

    try {
      // Hold the shared FTS5 write lane open while resolving live so we prove
      // backgroundCacheWrite: true never blocks overlay paint on a contended FTS lane.
      let releaseFtsLane!: () => void;
      const ftsLaneEntered = new Promise<void>((resolveEntered) => {
        void serializeCacheFtsWrite(opened.store, async () => {
          resolveEntered();
          await new Promise<void>((resolveRelease) => {
            releaseFtsLane = resolveRelease;
          });
        });
      });
      await ftsLaneEntered;

      try {
        const liveRes = await resolveCalendarEventOverlayTarget({
          target: {
            kind: 'calendar-event',
            appId: 'calendar',
            id: 'evt_store_live',
            canonicalPath: '/calendar/events/evt_store_live',
          },
          calendarStore,
          apiClient,
          isOffline: false,
        });
        expect(liveRes).toMatchObject({
          kind: 'live',
          document: { id: 'evt_store_live', summary: 'Store Live Sync' },
        });
      } finally {
        releaseFtsLane();
      }

      await drain();
      const persisted = await calendarStore.readEventDetail('evt_store_live');
      expect(persisted?.summary).toBe('Store Live Sync');

      // When calendarStore === null (hydrating / storage_error), falls back cleanly to online-only apiClient
      const nullStoreRes = await resolveCalendarEventOverlayTarget({
        target: {
          kind: 'calendar-event',
          appId: 'calendar',
          id: 'evt_store_live',
          canonicalPath: '/calendar/events/evt_store_live',
        },
        calendarStore: null,
        apiClient,
        isOffline: false,
      });
      expect(nullStoreRes).toMatchObject({
        kind: 'live',
        document: { id: 'evt_store_live', summary: 'Store Live Sync' },
      });
    } finally {
      await drain();
      await opened.store.close();
    }
  });

  it('keeps online recurring-occurrence seeding strictly exact (no master RSVP bleed or other-occurrence retarget) and strips participation on offline master fallback', async () => {
    const occ1 = '2026-12-21T10:00:00Z';
    const occ2 = '2026-12-28T10:00:00Z';
    const masterDoc = makeEventDoc({
      id: 'evt_series',
      summary: 'Weekly Sync (Master)',
      start: '2026-12-07T10:00:00Z',
      end: '2026-12-07T10:30:00Z',
      wall_start: '2026-12-07T10:00:00',
      wall_end: '2026-12-07T10:30:00',
      recurring: true,
      can_counter: true,
      participation: 'accepted',
      attendee_statuses: [{ email: 'alice@example.test', name: 'Alice', status: 'accepted' }],
    });
    const otherOccDoc = makeEventDoc({
      id: 'evt_series',
      recurrence_id: occ2,
      summary: 'Weekly Sync (Dec 28)',
      start: occ2,
      end: '2026-12-28T10:30:00Z',
      wall_start: '2026-12-28T10:00:00',
      wall_end: '2026-12-28T10:30:00',
      recurring: true,
      participation: 'declined',
    });
    const liveOcc1Doc = makeEventDoc({
      id: 'evt_series',
      recurrence_id: occ1,
      summary: 'Weekly Sync (Dec 21)',
      start: occ1,
      end: '2026-12-21T10:30:00Z',
      wall_start: '2026-12-21T10:00:00',
      wall_end: '2026-12-21T10:30:00',
      recurring: true,
      participation: 'needs_action',
    });

    const apiClient = createFakeApiClient({
      get: async (routePath, init) => {
        const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
        const recId = (init as { params?: { query?: { recurrence_id?: string } } })?.params?.query
          ?.recurrence_id;
        if (routePath === '/api/v1/calendar/events/{id}' && id === 'evt_series' && recId === occ1) {
          return { response: { status: 200, ok: true }, data: liveOcc1Doc };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    const opened = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-cal-recurring.db'),
      driver: createNodeSqliteDriver(),
    });
    const { calendarStore, drain } = createTestCalendarStore(opened.store, apiClient);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
    });

    const occ1Target: WorkspaceLinkTarget = {
      kind: 'calendar-event',
      appId: 'calendar',
      id: 'evt_series',
      occurrence: occ1,
      date: '2026-12-21',
      canonicalPath: `/calendar/events/evt_series?occ=${encodeURIComponent(occ1)}&date=2026-12-21`,
    };

    try {
      // Seed BOTH QueryClient and SQLite with master + a DIFFERENT occurrence (occ2), NOT occ1.
      queryClient.setQueryData(['calendar', 'event', 'evt_series', ''], masterDoc);
      queryClient.setQueryData(['calendar', 'event', 'evt_series', occ2], otherOccDoc);
      queryClient.setQueryData(['calendar', 'occurrences', '2026-12-01', '2027-01-01', 'UTC'], {
        items: [
          {
            id: 'evt_series',
            calendar_id: 'cal_work',
            summary: 'Weekly Sync (Dec 28)',
            start: occ2,
            end: '2026-12-28T10:30:00Z',
            editable_start: true,
            recurring: true,
            recurrence_id: occ2,
            etag: '"o2"',
            participation: 'declined',
          },
        ],
        incomplete: false,
      });
      await calendarStore.upsertCachedEventDocuments([masterDoc, otherOccDoc]);

      // (a) Online resolution for occ1 MUST NOT invoke onCachedHit with master or occ2.
      const onlineCachedHits: CalendarEventDocument[] = [];
      const onlineRes = await resolveCalendarEventOverlayTarget({
        target: occ1Target,
        calendarStore,
        apiClient,
        queryClient,
        isOffline: false,
        onCachedHit: (hit) => {
          onlineCachedHits.push(hit.document);
        },
      });
      expect(onlineCachedHits).toEqual([]);
      expect(onlineRes).toMatchObject({
        kind: 'live',
        document: {
          id: 'evt_series',
          recurrence_id: occ1,
          participation: 'needs_action',
        },
      });
      await drain();

      // Now test (b) offline master fallback when ONLY master + occ2 exist (no occ1).
      const openedOffline = await openCacheDatabase({
        dbPath: path.join(tempDir, 'cache-cal-recurring-offline.db'),
        driver: createNodeSqliteDriver(),
      });
      const { calendarStore: offlineStore, drain: drainOffline } = createTestCalendarStore(
        openedOffline.store,
        apiClient,
      );
      const offlineQueryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });

      try {
        // Case b1: ONLY occ2 (different occurrence) exists in BOTH QueryClient and SQLite -> MUST NOT retarget to occ2!
        offlineQueryClient.setQueryData(['calendar', 'event', 'evt_series', occ2], otherOccDoc);
        offlineQueryClient.setQueryData(
          ['calendar', 'occurrences', '2026-12-01', '2027-01-01', 'UTC'],
          {
            items: [
              {
                id: 'evt_series',
                calendar_id: 'cal_work',
                summary: 'Weekly Sync (Dec 28)',
                start: occ2,
                end: '2026-12-28T10:30:00Z',
                editable_start: true,
                recurring: true,
                recurrence_id: occ2,
                etag: '"o2"',
              },
            ],
            incomplete: false,
          },
        );
        await offlineStore.upsertCachedOccurrences([
          {
            id: 'evt_series',
            calendar_id: 'cal_work',
            summary: 'Weekly Sync (Dec 28)',
            start: occ2,
            end: '2026-12-28T10:30:00Z',
            editable_start: true,
            recurring: true,
            recurrence_id: occ2,
            etag: '"o2"',
          },
        ]);

        const wrongOccOffline = await resolveCalendarEventOverlayTarget({
          target: occ1Target,
          calendarStore: offlineStore,
          queryClient: offlineQueryClient,
          isOffline: true,
        });
        expect(wrongOccOffline).toEqual({
          kind: 'offline-unavailable',
          message: "Can't open this offline",
        });

        // Case b2: Master exists in SQLite (with participation + attendee_statuses + can_counter: true)
        // -> offline fallback strips interactive participation and preserves requested occurrence & date.
        await offlineStore.upsertCachedEventDocuments([masterDoc]);
        const sqlMasterFallback = await resolveCalendarEventOverlayTarget({
          target: occ1Target,
          calendarStore: offlineStore,
          queryClient: offlineQueryClient,
          isOffline: true,
        });
        expect(sqlMasterFallback.kind).toBe('cached-offline');
        if (sqlMasterFallback.kind === 'cached-offline') {
          expect(sqlMasterFallback.document.summary).toBe('Weekly Sync (Master)');
          expect(sqlMasterFallback.document.participation).toBeUndefined();
          expect(sqlMasterFallback.document.attendee_statuses).toBeUndefined();
          expect(sqlMasterFallback.document.can_counter).toBe(false);
          expect(sqlMasterFallback.resolvedTarget.occurrence).toBe(occ1);
          expect(sqlMasterFallback.resolvedTarget.date).toBe('2026-12-21');
        }

        // Case b3: Master exists ONLY in QueryClient (stores === null) -> strips participation too!
        offlineQueryClient.setQueryData(['calendar', 'event', 'evt_series', ''], masterDoc);
        const qcMasterFallback = await resolveCalendarEventOverlayTarget({
          target: occ1Target,
          calendarStore: null,
          queryClient: offlineQueryClient,
          isOffline: true,
        });
        expect(qcMasterFallback.kind).toBe('cached-offline');
        if (qcMasterFallback.kind === 'cached-offline') {
          expect(qcMasterFallback.document.summary).toBe('Weekly Sync (Master)');
          expect(qcMasterFallback.document.participation).toBeUndefined();
          expect(qcMasterFallback.document.attendee_statuses).toBeUndefined();
          expect(qcMasterFallback.document.can_counter).toBe(false);
          expect(qcMasterFallback.resolvedTarget.occurrence).toBe(occ1);
          expect(qcMasterFallback.resolvedTarget.date).toBe('2026-12-21');
        }
      } finally {
        offlineQueryClient.clear();
        await drainOffline();
        await openedOffline.store.close();
      }
    } finally {
      queryClient.clear();
      await drain();
      await opened.store.close();
    }
  });

  it('purges QueryClient detail and occurrence caches on direct 404 and returns offline-unavailable when link-healing hits a network error', async () => {
    const occId = '2026-12-21T10:00:00Z';
    const deletedDoc = makeEventDoc({
      id: 'evt_404_neterr',
      summary: 'Deleted Cached Event',
      recurrence_id: occId,
    });
    const masterDeletedDoc = makeEventDoc({
      id: 'evt_404_neterr',
      summary: 'Deleted Cached Master',
    });

    const apiClient = createFakeApiClient({
      get: async (routePath, init) => {
        const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
        if (routePath === '/api/v1/calendar/events/{id}' && id === 'evt_404_neterr') {
          return {
            response: { status: 404, ok: false },
            error: { status: 404, code: 'not_found', detail: 'Not found' },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
      post: async (routePath) => {
        if (routePath === '/api/v1/notes/resolve-item-link') {
          throw new TypeError('Network request failed');
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    const opened = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-cal-404-neterr.db'),
      driver: createNodeSqliteDriver(),
    });
    const { calendarStore, drain } = createTestCalendarStore(opened.store, apiClient);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
    });

    try {
      queryClient.setQueryData(['calendar', 'event', 'evt_404_neterr', ''], masterDeletedDoc);
      queryClient.setQueryData(['calendar', 'event', 'evt_404_neterr', occId], deletedDoc);
      queryClient.setQueryData(['calendar', 'occurrences', '2026-12-01', '2027-01-01', 'UTC'], {
        items: [
          {
            id: 'evt_404_neterr',
            calendar_id: 'cal_work',
            summary: 'Deleted Cached Event',
            start: occId,
            end: '2026-12-21T11:00:00Z',
            editable_start: true,
            recurring: true,
            recurrence_id: occId,
            etag: '"d1"',
          },
          {
            id: 'evt_keep',
            calendar_id: 'cal_work',
            summary: 'Unrelated Event',
            start: '2026-12-22T10:00:00Z',
            end: '2026-12-22T11:00:00Z',
            editable_start: true,
            recurring: false,
            etag: '"k1"',
          },
        ],
        incomplete: false,
      });
      await calendarStore.upsertCachedEventDocuments([masterDeletedDoc, deletedDoc]);

      const cachedHits: CalendarEventDocument[] = [];
      const res = await resolveCalendarEventOverlayTarget({
        target: {
          kind: 'calendar-event',
          appId: 'calendar',
          id: 'evt_404_neterr',
          occurrence: occId,
          canonicalPath: `/calendar/events/evt_404_neterr?occ=${encodeURIComponent(occId)}`,
        },
        calendarStore,
        apiClient,
        queryClient,
        isOffline: false,
        onCachedHit: (hit) => {
          cachedHits.push(hit.document);
        },
      });

      // Online cache-first paint fired before the server 404 arrived...
      expect(cachedHits).toHaveLength(1);
      expect(cachedHits[0]?.id).toBe('evt_404_neterr');
      // ...and the final result MUST be offline-unavailable instead of resurfacing the deleted copy!
      expect(res).toEqual({
        kind: 'offline-unavailable',
        message: "Can't open this offline",
      });

      // Both QueryClient detail and occurrence caches must be purged of evt_404_neterr (keeping evt_keep).
      expect(queryClient.getQueryData(['calendar', 'event', 'evt_404_neterr', ''])).toBeUndefined();
      expect(
        queryClient.getQueryData(['calendar', 'event', 'evt_404_neterr', occId]),
      ).toBeUndefined();
      expect(
        queryClient.getQueryData<{ readonly items: readonly { readonly id: string }[] }>([
          'calendar',
          'occurrences',
          '2026-12-01',
          '2027-01-01',
          'UTC',
        ])?.items,
      ).toEqual([expect.objectContaining({ id: 'evt_keep' })]);

      await drain();
      expect(
        await calendarStore.readEventDetail('evt_404_neterr', {
          recurrenceId: occId,
          allowMasterFallback: true,
          fallbackToSearchIndex: true,
        }),
      ).toBeNull();
    } finally {
      queryClient.clear();
      await drain();
      await opened.store.close();
    }
  });

  it('rejects unstripped master cached under eventDetail(id, recurrenceId) online and strips it offline, prefers full SQLite doc over bare occurrence row, preserves unaffected/invalidated range metadata on 404 purge, and preserves requested occurrence date on live/healed master responses', async () => {
    const occ1 = '2026-12-21T10:00:00Z';
    const masterDoc = makeEventDoc({
      id: 'evt_qc_master_under_occ',
      summary: 'Master Parked Under Occurrence Key',
      start: '2026-12-07T10:00:00Z',
      end: '2026-12-07T10:30:00Z',
      wall_start: '2026-12-07T10:00:00',
      wall_end: '2026-12-07T10:30:00',
      recurring: true,
      can_counter: true,
      participation: 'accepted',
      attendee_statuses: [{ email: 'alice@example.test', name: 'Alice', status: 'accepted' }],
    });
    const liveOccDoc = makeEventDoc({
      id: 'evt_qc_master_under_occ',
      summary: 'Master Response For Occurrence',
      start: '2026-12-07T10:00:00Z',
      end: '2026-12-07T10:30:00Z',
      wall_start: '2026-12-07T10:00:00',
      wall_end: '2026-12-07T10:30:00',
      recurring: true,
      participation: 'needs_action',
    });
    const fullSqliteDoc = makeEventDoc({
      id: 'evt_full_vs_bare',
      summary: 'Full SQLite Event',
      location: 'Conf Room 9',
      description: 'Full agenda details from SQLite',
      attendees: ['bob@example.test'],
    });
    const healedMasterDoc = makeEventDoc({
      id: 'evt_healed_master',
      summary: 'Healed Recurring Series',
      start: '2026-11-02T10:00:00Z',
      end: '2026-11-02T10:30:00Z',
      wall_start: '2026-11-02T10:00:00',
      wall_end: '2026-11-02T10:30:00',
      recurring: true,
    });

    const apiClient = createFakeApiClient({
      get: async (routePath, init) => {
        const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
        if (routePath === '/api/v1/calendar/events/{id}' && id === 'evt_qc_master_under_occ') {
          return { response: { status: 200, ok: true }, data: liveOccDoc };
        }
        if (routePath === '/api/v1/calendar/events/{id}' && id === 'evt_healed_master') {
          return { response: { status: 200, ok: true }, data: healedMasterDoc };
        }
        return {
          response: { status: 404, ok: false },
          error: { status: 404, code: 'not_found', detail: 'Not found' },
        };
      },
      post: async (routePath, init) => {
        const targetId = (init as { body?: { target_id?: string } })?.body?.target_id;
        if (routePath === '/api/v1/notes/resolve-item-link' && targetId === 'evt_404_meta') {
          throw new TypeError('Network request failed');
        }
        if (routePath === '/api/v1/notes/resolve-item-link' && targetId === 'evt_old_series') {
          return {
            response: { status: 200, ok: true },
            data: {
              status: 'live',
              kind: 'event',
              target_id: 'evt_healed_master',
              title: 'Healed Recurring Series',
              canonical_uri: 'outpost-item://event/evt_healed_master',
              calendar_id: 'cal_work',
              uid: 'series@example.test',
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    const opened = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-cal-critic.db'),
      driver: createNodeSqliteDriver(),
    });
    const { calendarStore, drain } = createTestCalendarStore(opened.store, apiClient);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
    });

    try {
      // Finding 1: unstripped master parked under eventDetail(id, occ1)
      queryClient.setQueryData(['calendar', 'event', 'evt_qc_master_under_occ', occ1], masterDoc);

      const occTarget: WorkspaceLinkTarget = {
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_qc_master_under_occ',
        occurrence: occ1,
        date: '2026-12-21',
        canonicalPath: `/calendar/events/evt_qc_master_under_occ?occ=${encodeURIComponent(occ1)}&date=2026-12-21`,
      };

      // Online: MUST NOT fire onCachedHit with the unstripped master!
      const onlineHits: CalendarEventDocument[] = [];
      const liveMasterRes = await resolveCalendarEventOverlayTarget({
        target: occTarget,
        calendarStore,
        apiClient,
        queryClient,
        isOffline: false,
        onCachedHit: (hit) => {
          onlineHits.push(hit.document);
        },
      });
      expect(onlineHits).toEqual([]);
      // Finding 4 (live): server returned master start (2026-12-07) without recurrence_id; preserve requested occurrence date!
      expect(liveMasterRes.kind).toBe('live');
      if (liveMasterRes.kind === 'live') {
        expect(liveMasterRes.resolvedTarget.date).toBe('2026-12-21');
        expect(liveMasterRes.resolvedTarget.occurrence).toBe(occ1);
      }

      // Offline: re-seed unstripped master under eventDetail(id, occ1) with empty store -> strips participation!
      queryClient.setQueryData(['calendar', 'event', 'evt_qc_master_under_occ', occ1], masterDoc);
      const offlineStrippedRes = await resolveCalendarEventOverlayTarget({
        target: occTarget,
        calendarStore: null,
        queryClient,
        isOffline: true,
      });
      expect(offlineStrippedRes.kind).toBe('cached-offline');
      if (offlineStrippedRes.kind === 'cached-offline') {
        expect(offlineStrippedRes.document.participation).toBeUndefined();
        expect(offlineStrippedRes.document.attendee_statuses).toBeUndefined();
        expect(offlineStrippedRes.document.can_counter).toBe(false);
        expect(offlineStrippedRes.resolvedTarget.date).toBe('2026-12-21');
      }

      // Finding 3: bare QueryClient occurrence list row MUST NOT beat full SQLite document!
      queryClient.setQueryData(['calendar', 'occurrences', '2026-12-01', '2027-01-01', 'UTC'], {
        items: [
          {
            id: 'evt_full_vs_bare',
            calendar_id: 'cal_work',
            summary: 'Bare Occurrence Row',
            start: '2026-12-20T10:00:00Z',
            end: '2026-12-20T11:00:00Z',
            editable_start: true,
            recurring: false,
            etag: '"b1"',
          },
        ],
        incomplete: false,
      });
      await calendarStore.upsertCachedEventDocuments([fullSqliteDoc]);

      const fullWinsRes = await resolveCalendarEventOverlayTarget({
        target: {
          kind: 'calendar-event',
          appId: 'calendar',
          id: 'evt_full_vs_bare',
          canonicalPath: '/calendar/events/evt_full_vs_bare',
        },
        calendarStore,
        queryClient,
        isOffline: true,
      });
      expect(fullWinsRes.kind).toBe('cached-offline');
      if (fullWinsRes.kind === 'cached-offline') {
        expect(fullWinsRes.document.summary).toBe('Full SQLite Event');
        expect(fullWinsRes.document.location).toBe('Conf Room 9');
        expect(fullWinsRes.document.description).toBe('Full agenda details from SQLite');
        expect(fullWinsRes.document.attendees).toEqual(['bob@example.test']);
      }

      // Finding 2: 404 purge preserves dataUpdatedAt & isInvalidated on unaffected AND affected invalidated ranges!
      const unaffectedKey = ['calendar', 'occurrences', '2026-10-01', '2026-11-01', 'UTC'] as const;
      const affectedKey = ['calendar', 'occurrences', '2026-11-01', '2026-12-01', 'UTC'] as const;
      const unaffectedUpdatedAt = 1_700_000_111_000;
      const affectedUpdatedAt = 1_700_000_222_000;

      queryClient.setQueryData(
        unaffectedKey,
        {
          items: [
            {
              id: 'evt_oct_only',
              calendar_id: 'cal_work',
              summary: 'October Event',
              start: '2026-10-15T10:00:00Z',
              end: '2026-10-15T11:00:00Z',
              editable_start: true,
              recurring: false,
              etag: '"oct1"',
            },
          ],
          incomplete: false,
        },
        { updatedAt: unaffectedUpdatedAt },
      );
      queryClient.setQueryData(
        affectedKey,
        {
          items: [
            {
              id: 'evt_404_meta',
              calendar_id: 'cal_work',
              summary: 'To Be Purged',
              start: '2026-11-10T10:00:00Z',
              end: '2026-11-10T11:00:00Z',
              editable_start: true,
              recurring: false,
              etag: '"del_meta"',
            },
            {
              id: 'evt_nov_keep',
              calendar_id: 'cal_work',
              summary: 'November Keep',
              start: '2026-11-12T10:00:00Z',
              end: '2026-11-12T11:00:00Z',
              editable_start: true,
              recurring: false,
              etag: '"nov1"',
            },
          ],
          incomplete: false,
        },
        { updatedAt: affectedUpdatedAt },
      );
      await queryClient.invalidateQueries({
        queryKey: unaffectedKey,
        exact: true,
        refetchType: 'none',
      });
      await queryClient.invalidateQueries({
        queryKey: affectedKey,
        exact: true,
        refetchType: 'none',
      });

      const purgeRes = await resolveCalendarEventOverlayTarget({
        target: {
          kind: 'calendar-event',
          appId: 'calendar',
          id: 'evt_404_meta',
          canonicalPath: '/calendar/events/evt_404_meta',
        },
        calendarStore,
        apiClient,
        queryClient,
        isOffline: false,
      });
      expect(purgeRes).toEqual({
        kind: 'offline-unavailable',
        message: "Can't open this offline",
      });

      const unaffectedState = queryClient.getQueryState(unaffectedKey);
      expect(unaffectedState?.dataUpdatedAt).toBe(unaffectedUpdatedAt);
      expect(unaffectedState?.isInvalidated).toBe(true);

      const affectedState = queryClient.getQueryState(affectedKey);
      expect(affectedState?.dataUpdatedAt).toBe(affectedUpdatedAt);
      expect(affectedState?.isInvalidated).toBe(true);
      expect(
        queryClient.getQueryData<{ readonly items: readonly { readonly id: string }[] }>(
          affectedKey,
        )?.items,
      ).toEqual([expect.objectContaining({ id: 'evt_nov_keep' })]);

      // Finding 4 (healed): preserve requested occurrence date when healed response carries master start
      const healedRes = await resolveCalendarEventOverlayTarget({
        target: {
          kind: 'calendar-event',
          appId: 'calendar',
          id: 'evt_old_series',
          uid: 'series@example.test',
          occurrence: occ1,
          date: '2026-12-21',
          canonicalPath: `/calendar/events/evt_old_series?uid=series%40example.test&occ=${encodeURIComponent(occ1)}&date=2026-12-21`,
        },
        calendarStore,
        apiClient,
        queryClient,
        isOffline: false,
      });
      expect(healedRes.kind).toBe('healed');
      if (healedRes.kind === 'healed') {
        expect(healedRes.resolvedTarget.date).toBe('2026-12-21');
        expect(healedRes.resolvedTarget.occurrence).toBe(occ1);
      }
    } finally {
      queryClient.clear();
      await drain();
      await opened.store.close();
    }
  });

  it('resolves live, archived, trashed, deleted, 404-healed, and offline-cached Tasks through stores.tasks (by tsk_ ID or case-insensitive T-n ref)', async () => {
    const activeTask = makeTaskResource({
      id: 'tsk_12',
      task_number: 12,
      ref: 'T-12',
      title: 'Prepare launch checklist',
    });
    const archivedTask = makeTaskResource({
      id: 'tsk_30',
      task_number: 30,
      ref: 'T-30',
      title: 'Archived Q3 wrap-up',
      archived_at: '2026-12-19T11:00:00Z',
    });
    const trashedTask = makeTaskResource({
      id: 'tsk_trash',
      task_number: 40,
      ref: 'T-40',
      title: 'Old spec draft',
      deleted_at: '2026-12-19T14:00:00Z',
    });
    const healedTask = makeTaskResource({
      id: 'tsk_healed_55',
      task_number: 55,
      ref: 'T-55',
      title: 'Healed Task 55',
    });
    const healedArchivedTask = makeTaskResource({
      id: 'tsk_healed_56',
      task_number: 56,
      ref: 'T-56',
      title: 'Healed Archived Task 56',
      archived_at: '2026-12-19T13:00:00Z',
    });
    const healedTrashedTask = makeTaskResource({
      id: 'tsk_healed_57',
      task_number: 57,
      ref: 'T-57',
      title: 'Healed Trashed Task 57',
      deleted_at: '2026-12-19T15:00:00Z',
    });

    const apiClient = createFakeApiClient({
      get: async (routePath, init) => {
        const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
        if (
          routePath === '/api/v1/tasks/{id}' &&
          (id?.toUpperCase() === 'T-12' || id === 'tsk_12')
        ) {
          return { response: { status: 200, ok: true }, data: activeTask };
        }
        if (routePath === '/api/v1/tasks/{id}' && (id === 'T-30' || id === 'tsk_30')) {
          return { response: { status: 200, ok: true }, data: archivedTask };
        }
        if (routePath === '/api/v1/tasks/{id}' && id === 'T-40') {
          return { response: { status: 200, ok: true }, data: trashedTask };
        }
        if (routePath === '/api/v1/tasks/{id}' && id === 'tsk_healed_55') {
          return { response: { status: 200, ok: true }, data: healedTask };
        }
        if (routePath === '/api/v1/tasks/{id}' && id === 'tsk_healed_56') {
          return { response: { status: 200, ok: true }, data: healedArchivedTask };
        }
        if (routePath === '/api/v1/tasks/{id}' && id === 'tsk_healed_57') {
          return { response: { status: 200, ok: true }, data: healedTrashedTask };
        }
        if (routePath === '/api/v1/tasks/{id}' && id === 'T-77-neterr') {
          throw new TypeError('Network request failed');
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
      post: async (routePath, init) => {
        if (routePath === '/api/v1/notes/resolve-item-link') {
          const targetId = (init as { body?: { target_id?: string } })?.body?.target_id;
          if (targetId === 'T-404-trash') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'trashed',
                kind: 'task',
                target_id: 'tsk_404_trash',
                ref: 'T-404',
                title: 'Trashed via resolve-item-link',
                canonical_uri: 'outpost-item://task/T-404',
              },
            };
          }
          if (targetId === 'T-55-old') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'task',
                target_id: 'tsk_healed_55',
                title: 'Healed Task 55',
                canonical_uri: 'outpost-item://task/T-55',
              },
            };
          }
          if (targetId === 'T-56-old') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'task',
                target_id: 'tsk_healed_56',
                title: 'Healed Archived Task 56',
                canonical_uri: 'outpost-item://task/T-56',
              },
            };
          }
          if (targetId === 'T-57-old') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'task',
                target_id: 'tsk_healed_57',
                title: 'Healed Trashed Task 57',
                canonical_uri: 'outpost-item://task/T-57',
              },
            };
          }
          if (targetId === 'T-404-resolve-neterr') {
            throw new TypeError('Network request failed');
          }
          return {
            response: { status: 200, ok: true },
            data: {
              status: 'deleted',
              kind: 'task',
              target_id: targetId ?? 'T-999',
              title: '',
              canonical_uri: `outpost-item://task/${targetId ?? 'T-999'}`,
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    const driver = createNodeSqliteDriver();
    const opened = await openCacheDatabase({
      dbPath: path.join(tempDir, 'tasks-store.db'),
      driver,
    });
    const { tasksStore, drain } = createTestTasksStore(opened.store, apiClient);

    try {
      // 1) Online resolution via stores.tasks.fetchTask caches fetched Tasks into SQLite asynchronously
      const live = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-12', canonicalPath: '/tasks/T-12' },
        tasksStore,
        apiClient,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(live).toMatchObject({
        kind: 'live',
        task: { id: 'tsk_12', ref: 'T-12', title: 'Prepare launch checklist' },
      });
      await drain();
      expect((await tasksStore.readTask('t-12'))?.id).toBe('tsk_12');

      // Archived task online -> view: 'archive'
      const archivedOnline = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-30', canonicalPath: '/tasks/T-30' },
        tasksStore,
        apiClient,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(archivedOnline).toMatchObject({
        kind: 'live',
        task: { id: 'tsk_30', ref: 'T-30', archived_at: '2026-12-19T11:00:00Z' },
        resolvedTarget: { id: 'tsk_30', view: 'archive' },
      });

      // Trashed task online -> "This task is in Trash." + view: 'trash'
      const trashed = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-40', canonicalPath: '/tasks/T-40' },
        tasksStore,
        apiClient,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(trashed).toMatchObject({
        kind: 'trashed',
        trashView: 'tasks',
        trashTitle: 'Old spec draft',
        resolvedTarget: { id: 'tsk_trash', view: 'trash' },
        message: 'This task is in Trash.',
      });

      // HTTP 404 -> resolve-item-link trashed
      const trashedViaResolve = await resolveTaskOverlayTarget({
        target: {
          kind: 'task',
          appId: 'tasks',
          id: 'T-404-trash',
          canonicalPath: '/tasks/T-404-trash',
        },
        tasksStore,
        apiClient,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(trashedViaResolve).toMatchObject({
        kind: 'trashed',
        trashView: 'tasks',
        trashTitle: 'Trashed via resolve-item-link',
        resolvedTarget: { view: 'trash' },
        message: 'This task is in Trash.',
      });

      // HTTP 404 -> resolve-item-link healed live (active, archived, and trashed targets)
      const healedLive = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-55-old', canonicalPath: '/tasks/T-55-old' },
        tasksStore,
        apiClient,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(healedLive).toMatchObject({
        kind: 'live',
        task: { id: 'tsk_healed_55', ref: 'T-55', title: 'Healed Task 55' },
      });
      await drain();
      expect((await tasksStore.readTask('t-55'))?.id).toBe('tsk_healed_55');

      const healedArchived = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-56-old', canonicalPath: '/tasks/T-56-old' },
        tasksStore,
        apiClient,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(healedArchived).toMatchObject({
        kind: 'live',
        task: { id: 'tsk_healed_56', ref: 'T-56', archived_at: '2026-12-19T13:00:00Z' },
        resolvedTarget: { id: 'tsk_healed_56', view: 'archive' },
      });

      const healedTrashed = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-57-old', canonicalPath: '/tasks/T-57-old' },
        tasksStore,
        apiClient,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(healedTrashed).toMatchObject({
        kind: 'trashed',
        trashView: 'tasks',
        trashTitle: 'Healed Trashed Task 57',
        task: { id: 'tsk_healed_57', ref: 'T-57', deleted_at: '2026-12-19T15:00:00Z' },
        resolvedTarget: { id: 'tsk_healed_57', view: 'trash' },
        message: 'This task is in Trash.',
      });

      // HTTP 404 on a previously cached task evicts the stale row asynchronously via stores.tasks.fetchTask
      await tasksStore.upsertCachedTasks([
        makeTaskResource({ id: 'tsk_999', task_number: 999, ref: 'T-999', title: 'Stale 999' }),
      ]);
      expect(await tasksStore.readTask('T-999')).not.toBeNull();

      const deleted = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-999', canonicalPath: '/tasks/T-999' },
        tasksStore,
        apiClient,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(deleted).toMatchObject({
        kind: 'deleted',
        message: 'This task was deleted.',
      });
      await drain();
      expect(await tasksStore.readTask('T-999')).toBeNull();

      // Primary 404 + resolve-item-link network error must return 'deleted' (never resurrect stale cache or flip offline)
      await tasksStore.upsertCachedTasks([
        makeTaskResource({
          id: 'T-404-resolve-neterr',
          task_number: 404,
          ref: 'T-404-resolve-neterr',
          title: 'Stale Before 404',
        }),
      ]);
      const deletedAfterResolveNetErr = await resolveTaskOverlayTarget({
        target: {
          kind: 'task',
          appId: 'tasks',
          id: 'T-404-resolve-neterr',
          canonicalPath: '/tasks/T-404-resolve-neterr',
        },
        tasksStore,
        apiClient,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(deletedAfterResolveNetErr).toEqual({
        kind: 'deleted',
        message: 'This task was deleted.',
      });
      await drain();
      expect(await tasksStore.readTask('T-404-resolve-neterr')).toBeNull();

      // Ensure all background writes from earlier online fetches have settled before offline assertions.
      await drain();

      // 2) Offline resolution via stores.tasks.readTask (bulk + FTS fallback, active/Archive/Trash, case-insensitive T- ref)
      const offlineActive = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 't-012', canonicalPath: '/tasks/t-012' },
        tasksStore,
        timezone: 'UTC',
        isOffline: true,
      });
      expect(offlineActive).toMatchObject({
        kind: 'cached-offline',
        task: { id: 'tsk_12', ref: 'T-12', title: 'Prepare launch checklist' },
        resolvedTarget: { id: 'tsk_12' },
      });

      const offlineArchived = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 't-30', canonicalPath: '/tasks/t-30' },
        tasksStore,
        timezone: 'UTC',
        isOffline: true,
      });
      expect(offlineArchived).toMatchObject({
        kind: 'cached-offline',
        task: { id: 'tsk_30', ref: 'T-30', archived_at: '2026-12-19T11:00:00Z' },
        resolvedTarget: { id: 'tsk_30', view: 'archive' },
      });

      const offlineTrashed = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 't-40', canonicalPath: '/tasks/t-40' },
        tasksStore,
        timezone: 'UTC',
        isOffline: true,
      });
      expect(offlineTrashed).toMatchObject({
        kind: 'trashed',
        trashView: 'tasks',
        trashTitle: 'Old spec draft',
        offlineCached: true,
        resolvedTarget: { id: 'tsk_trash', view: 'trash' },
        message: 'This task is in Trash.',
      });

      // FTS-only fallback rows (active, archived, trashed) via stores.tasks.readTask
      await tasksStore.ingestSearchHits(
        [
          {
            taskId: 'tsk_fts_77',
            taskNumber: 77,
            ref: 'T-77',
            columnId: 'col_inbox',
            columnName: 'Inbox',
            title: 'Offline FTS Task',
            description: 'Cached markdown body',
            priority: 'medium',
            dueDate: '2026-12-25',
            tags: ['release'],
            hasRecurrence: false,
            isBlocked: false,
          },
          {
            taskId: 'tsk_fts_78',
            taskNumber: 78,
            ref: 'T-78',
            columnId: 'col_inbox',
            columnName: 'Inbox',
            title: 'Offline FTS Archived Task',
            description: '',
            priority: 'low',
            archivedAt: '2026-12-19T09:00:00Z',
            tags: [],
            hasRecurrence: false,
            isBlocked: false,
          },
          {
            taskId: 'tsk_fts_79',
            taskNumber: 79,
            ref: 'T-79',
            columnId: 'col_inbox',
            columnName: 'Inbox',
            title: 'Offline FTS Trashed Task',
            description: '',
            priority: 'none',
            deletedAt: '2026-12-19T10:00:00Z',
            tags: [],
            hasRecurrence: false,
            isBlocked: false,
          },
        ],
        { fenceToken: tasksStore.captureFenceToken() },
      );

      const fromFts = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 't-77', canonicalPath: '/tasks/t-77' },
        tasksStore,
        timezone: 'UTC',
        isOffline: true,
      });
      expect(fromFts.kind).toBe('cached-offline');
      if (fromFts.kind === 'cached-offline') {
        expect(fromFts.task.id).toBe('tsk_fts_77');
        expect(fromFts.task.ref).toBe('T-77');
        expect(fromFts.task.title).toBe('Offline FTS Task');
        expect(fromFts.task.tags).toEqual(['release']);
      }

      const fromFtsArchived = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 't-78', canonicalPath: '/tasks/t-78' },
        tasksStore,
        timezone: 'UTC',
        isOffline: true,
      });
      expect(fromFtsArchived).toMatchObject({
        kind: 'cached-offline',
        task: { id: 'tsk_fts_78', archived_at: '2026-12-19T09:00:00Z' },
        resolvedTarget: { id: 'tsk_fts_78', view: 'archive' },
      });

      const fromFtsTrashed = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 't-79', canonicalPath: '/tasks/t-79' },
        tasksStore,
        timezone: 'UTC',
        isOffline: true,
      });
      expect(fromFtsTrashed).toMatchObject({
        kind: 'trashed',
        trashView: 'tasks',
        trashTitle: 'Offline FTS Trashed Task',
        offlineCached: true,
        resolvedTarget: { id: 'tsk_fts_79', view: 'trash' },
        message: 'This task is in Trash.',
      });

      // Transport error while online falls back cleanly to stores.tasks.readTask
      await tasksStore.upsertCachedTasks([
        makeTaskResource({
          id: 'T-77-neterr',
          task_number: 177,
          ref: 'T-177',
          title: 'Fallback On Network Error',
        }),
      ]);
      const netErrFallback = await resolveTaskOverlayTarget({
        target: {
          kind: 'task',
          appId: 'tasks',
          id: 'T-77-neterr',
          canonicalPath: '/tasks/T-77-neterr',
        },
        tasksStore,
        apiClient,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(netErrFallback).toMatchObject({
        kind: 'cached-offline',
        task: { id: 'T-77-neterr', title: 'Fallback On Network Error' },
      });

      const missing = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-888', canonicalPath: '/tasks/T-888' },
        tasksStore,
        timezone: 'UTC',
        isOffline: true,
      });
      expect(missing).toEqual({
        kind: 'offline-unavailable',
        message: "Can't open this offline",
      });

      // 3) Online-only fallback when tasksStore === null (e.g. hydrating / storage_error)
      const onlineOnlyFallback = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-12', canonicalPath: '/tasks/T-12' },
        tasksStore: null,
        apiClient,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(onlineOnlyFallback).toMatchObject({
        kind: 'live',
        task: { id: 'tsk_12', ref: 'T-12', title: 'Prepare launch checklist' },
      });

      // 4) Online SQLite-first onCachedHit fires for cached active/archived tasks (via stores.tasks.readTask)
      //    and skips trashed tasks, plus works when tasksStore is provided without a separate apiClient.
      const activeCachedHits: string[] = [];
      const storeOnlyLive = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 't-12', canonicalPath: '/tasks/t-12' },
        tasksStore,
        timezone: 'UTC',
        isOffline: false,
        onCachedHit: (hit) => activeCachedHits.push(hit.task.id),
      });
      expect(activeCachedHits).toEqual(['tsk_12']);
      expect(storeOnlyLive).toMatchObject({
        kind: 'live',
        task: { id: 'tsk_12', ref: 'T-12' },
      });

      const trashedCachedHits: string[] = [];
      const trashedOnlineWithCallback = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-40', canonicalPath: '/tasks/T-40' },
        tasksStore,
        apiClient,
        timezone: 'UTC',
        isOffline: false,
        onCachedHit: (hit) => trashedCachedHits.push(hit.task.id),
      });
      expect(trashedCachedHits).toEqual([]);
      expect(trashedOnlineWithCallback).toMatchObject({
        kind: 'trashed',
        trashView: 'tasks',
        message: 'This task is in Trash.',
      });

      // tasksStore-only 404 (no separate apiClient for resolve-item-link) still returns deleted cleanly
      const storeOnlyDeleted = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-999', canonicalPath: '/tasks/T-999' },
        tasksStore,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(storeOnlyDeleted).toEqual({
        kind: 'deleted',
        message: 'This task was deleted.',
      });

      // 5) Mismatched pre-upgrade bulk/FTS rows: older active bulk row + newer trashed search row -> 'trashed' offline
      await tasksStore.upsertCachedTasks([
        makeTaskResource({
          id: 'tsk_mismatch_trash',
          task_number: 201,
          ref: 'T-201',
          title: 'Active Bulk Older Row',
          updated_at: '2026-12-19T08:00:00Z',
        }),
      ]);
      await opened.store.withDatabase(async (db) => {
        await db.run(
          `UPDATE tasks_search_items
           SET deleted_at = ?, etag = ?, updated_at = ?
           WHERE task_id = ?`,
          ['2026-12-19T14:00:00Z', '"t201-trash"', '2026-12-19T14:00:00Z', 'tsk_mismatch_trash'],
        );
      });
      const mismatchedOfflineTrashed = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 't-201', canonicalPath: '/tasks/t-201' },
        tasksStore,
        timezone: 'UTC',
        isOffline: true,
      });
      expect(mismatchedOfflineTrashed).toMatchObject({
        kind: 'trashed',
        trashView: 'tasks',
        offlineCached: true,
        resolvedTarget: { id: 'tsk_mismatch_trash', view: 'trash' },
        message: 'This task is in Trash.',
      });

      // 6) Non-blocking backgroundCacheWrite: holding serializeCacheFtsWrite must NOT block resolveTaskOverlayTarget
      let releaseFtsLane!: () => void;
      let ftsLaneEntered!: () => void;
      const ftsEnteredPromise = new Promise<void>((resolve) => {
        ftsLaneEntered = resolve;
      });
      const ftsBlocker = serializeCacheFtsWrite(opened.store, async () => {
        ftsLaneEntered();
        await new Promise<void>((resolve) => {
          releaseFtsLane = resolve;
        });
      });
      await ftsEnteredPromise;

      try {
        const nonBlockingLive = await resolveTaskOverlayTarget({
          target: { kind: 'task', appId: 'tasks', id: 'T-12', canonicalPath: '/tasks/T-12' },
          tasksStore,
          apiClient,
          timezone: 'UTC',
          isOffline: false,
        });
        expect(nonBlockingLive).toMatchObject({
          kind: 'live',
          task: { id: 'tsk_12', ref: 'T-12', title: 'Prepare launch checklist' },
        });
      } finally {
        releaseFtsLane();
        await ftsBlocker;
      }

      await drain();
      expect((await tasksStore.readTask('tsk_12'))?.title).toBe('Prepare launch checklist');
    } finally {
      await drain();
      await opened.store.close();
    }
  });

  it('distinguishes online HTTP 403/500 errors from offline mode and caches resolved live items into TanStack Query (S3 + N6)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const cachedDoc = makeEventDoc({ id: 'evt_500', summary: 'Cached Event' });
    queryClient.setQueryData(['calendar', 'event', 'evt_500', ''], cachedDoc);

    const apiClient = createFakeApiClient({
      get: async (routePath, init) => {
        const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
        if (routePath === '/api/v1/calendar/events/{id}' && id === 'evt_500') {
          return {
            response: { status: 500, ok: false },
            error: { status: 500, code: 'internal_error', detail: 'Server failed' },
          };
        }
        if (routePath === '/api/v1/tasks/{id}' && id === 'T-403') {
          return {
            response: { status: 403, ok: false },
            error: { status: 403, code: 'forbidden', detail: 'Access denied' },
          };
        }
        if (routePath === '/api/v1/calendar/events/{id}' && id === 'evt_live_cache') {
          return {
            response: { status: 200, ok: true },
            data: makeEventDoc({ id: 'evt_live_cache', summary: 'Live Event Cached' }),
          };
        }
        if (routePath === '/api/v1/tasks/{id}' && id === 'T-12') {
          return {
            response: { status: 200, ok: true },
            data: makeTaskResource({ id: 'tsk_12', ref: 'T-12', title: 'Live Task Cached' }),
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    try {
      const eventErr = await resolveCalendarEventOverlayTarget({
        target: {
          kind: 'calendar-event',
          appId: 'calendar',
          id: 'evt_500',
          canonicalPath: '/calendar/events/evt_500',
        },
        apiClient,
        queryClient,
        isOffline: false,
      });
      expect(eventErr).toMatchObject({ kind: 'error', status: 500 });

      const taskErr = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-403', canonicalPath: '/tasks/T-403' },
        apiClient,
        queryClient,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(taskErr).toMatchObject({ kind: 'error', status: 403 });

      const liveEvent = await resolveCalendarEventOverlayTarget({
        target: {
          kind: 'calendar-event',
          appId: 'calendar',
          id: 'evt_live_cache',
          canonicalPath: '/calendar/events/evt_live_cache',
        },
        apiClient,
        queryClient,
        isOffline: false,
      });
      expect(liveEvent.kind).toBe('live');
      expect(queryClient.getQueryData(['calendar', 'event', 'evt_live_cache', ''])).toMatchObject({
        id: 'evt_live_cache',
        summary: 'Live Event Cached',
      });

      const liveTask = await resolveTaskOverlayTarget({
        target: { kind: 'task', appId: 'tasks', id: 'T-12', canonicalPath: '/tasks/T-12' },
        apiClient,
        queryClient,
        timezone: 'UTC',
        isOffline: false,
      });
      expect(liveTask.kind).toBe('live');
      expect(queryClient.getQueryData(['tasks', 'detail', 'tsk_12'])).toMatchObject({
        id: 'tsk_12',
        ref: 'T-12',
      });
      expect(queryClient.getQueryData(['tasks', 'detail', 'T-12'])).toMatchObject({
        id: 'tsk_12',
        ref: 'T-12',
      });
    } finally {
      queryClient.clear();
    }
  });

  it('resolves live, moved-to-Drive, trashed, deleted, wikilink, and offline-cached Note targets with web parity via resolve-item-link', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-link-note-'));
    const opened = await openCacheDatabase({
      driver: createNodeSqliteDriver(),
      dbPath: path.join(dir, 'cache.db'),
    });

    const apiClient = createFakeApiClient({
      get: async (routePath, init) => {
        const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
        const query = (init as { params?: { query?: Record<string, unknown> } })?.params?.query;
        if (routePath === '/api/v1/drive/items/{id}' && id === 'itm_moved_out') {
          return {
            response: { status: 200, ok: true },
            data: {
              id: 'itm_moved_out',
              name: 'Moved.md',
              path: '/Archive/Moved.md',
              kind: 'file',
              size_bytes: 120,
              modified_at: '2026-12-20T12:00:00Z',
              starred: false,
              etag: '"e1"',
              parent_id: 'fld_archive',
            },
          };
        }
        if (routePath === '/api/v1/notes') {
          return {
            response: { status: 200, ok: true },
            data: {
              items: [{ id: 'nte_anchor', title: 'Anchor' }],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        if (routePath === '/api/v1/notes/{id}/wikilink' && id === 'nte_anchor') {
          if (query?.target === 'Project Spec') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'resolved',
                creatable: false,
                target: { id: 'nte_spec_1', title: 'Project Spec', path: '/Notes/Project Spec.md' },
              },
            };
          }
          return {
            response: { status: 200, ok: true },
            data: { status: 'missing', creatable: true },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
      post: async (routePath, init) => {
        const body = (init as { body?: { kind?: string; target_id?: string } })?.body;
        if (routePath === '/api/v1/notes/resolve-item-link' && body?.kind === 'note') {
          if (body.target_id === 'nte_live') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'note',
                target_id: 'nte_live',
                title: 'Launch Checklist',
                canonical_uri: 'outpost-item://note/nte_live',
                parent_id: 'fld_notes',
                in_note_folder: true,
                rel_path: 'Notes/Launch Checklist.md',
              },
            };
          }
          if (body.target_id === 'nte_spec_1') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'note',
                target_id: 'nte_spec_1',
                title: 'Project Spec',
                canonical_uri: 'outpost-item://note/nte_spec_1',
                parent_id: 'fld_notes',
                in_note_folder: true,
                rel_path: 'Notes/Project Spec.md',
              },
            };
          }
          if (body.target_id === 'itm_moved_out') {
            // Go omits `in_note_folder` (`omitempty`) when false.
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'note',
                target_id: 'itm_moved_out',
                title: 'Moved.md',
                canonical_uri: 'outpost-item://note/itm_moved_out',
                parent_id: 'fld_archive',
                rel_path: 'Archive/Moved.md',
              },
            };
          }
          if (body.target_id === 'nte_trashed') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'trashed',
                kind: 'note',
                target_id: 'nte_trashed',
                title: 'Old Retro',
                canonical_uri: 'outpost-item://note/nte_trashed',
                in_note_folder: true,
              },
            };
          }
          if (body.target_id === 'nte_deleted') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'deleted',
                kind: 'note',
                target_id: 'nte_deleted',
                title: '',
                canonical_uri: 'outpost-item://note/nte_deleted',
              },
            };
          }
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    const { driveStore, drain: drainDriveStore } = createTestDriveStore(opened.store, apiClient);
    const { notesStore: rawNotesStore, drain: drainNotesStore } = createTestNotesStore(
      opened.store,
      apiClient,
    );
    const readLookupSpy = jest.fn((idOrWikilink: string, isWikilink: boolean) =>
      rawNotesStore.readNoteForLinkLookup(idOrWikilink, isWikilink),
    );
    const notesStore: NotesReadThroughStore = {
      ...rawNotesStore,
      readNoteForLinkLookup: readLookupSpy,
    };

    try {
      await notesStore.upsertOfflineNotes([
        {
          noteId: 'nte_cached_old',
          title: 'Offline Handbook',
          name: 'Offline Handbook.md',
          path: '/Notes/Archive/Offline Handbook.md',
          relPath: 'Notes/Archive/Offline Handbook.md',
          parentId: 'fld_archive',
          noteFolderId: 'fld_notes',
          inNoteFolder: true,
          pinned: false,
          tags: ['ops'],
          content: '# Older Offline Handbook',
          etag: '"etag-off-old"',
          modifiedAt: '2026-12-19T10:00:00Z',
        },
        {
          noteId: 'nte_cached',
          title: 'Offline Handbook',
          name: 'Offline Handbook.md',
          path: '/Notes/Offline Handbook.md',
          relPath: 'Notes/Offline Handbook.md',
          parentId: 'fld_notes',
          noteFolderId: 'fld_notes',
          inNoteFolder: true,
          pinned: false,
          tags: ['ops'],
          content: '# Offline Handbook\nAlways available.',
          etag: '"etag-off"',
          modifiedAt: '2026-12-20T10:00:00Z',
        },
        {
          noteId: 'local_note_draft_1',
          title: 'Queued Draft',
          name: 'Queued Draft.md',
          path: '/Notes/Queued Draft.md',
          relPath: 'Notes/Queued Draft.md',
          parentId: 'fld_notes',
          noteFolderId: 'fld_notes',
          inNoteFolder: true,
          pinned: false,
          tags: [],
          content: '# Queued Draft',
          etag: '"etag-local"',
          modifiedAt: '2026-12-20T11:00:00Z',
        },
      ]);

      const live = await resolveNoteOverlayTarget({
        target: { kind: 'note', appId: 'notes', id: 'nte_live', canonicalPath: '/notes/nte_live' },
        apiClient,
        queryClient,
        notesStore,
        isOffline: false,
      });
      expect(live).toMatchObject({
        kind: 'live',
        noteId: 'nte_live',
        title: 'Launch Checklist',
        resolvedTarget: { kind: 'note', appId: 'notes', id: 'nte_live', label: 'Launch Checklist' },
      });

      const wikilink = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'Project Spec',
          wikilinkTarget: 'Project Spec',
          label: 'Project Spec',
          canonicalPath: '/notes/Project%20Spec',
        },
        apiClient,
        queryClient,
        notesStore,
        isOffline: false,
      });
      expect(wikilink).toMatchObject({
        kind: 'live',
        noteId: 'nte_spec_1',
        title: 'Project Spec',
        resolvedTarget: { kind: 'note', appId: 'notes', id: 'nte_spec_1' },
      });

      const missingWikilink = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'Nonexistent Note',
          wikilinkTarget: 'Nonexistent Note',
          label: 'Nonexistent Note',
          canonicalPath: '/notes/Nonexistent%20Note',
        },
        apiClient,
        queryClient,
        notesStore,
        isOffline: false,
      });
      expect(missingWikilink).toEqual({
        kind: 'deleted',
        message: 'This note could not be found.',
      });

      const movedToDrive = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'itm_moved_out',
          canonicalPath: '/notes/itm_moved_out',
        },
        apiClient,
        queryClient,
        notesStore,
        driveStore,
        isOffline: false,
      });
      expect(movedToDrive).toMatchObject({
        kind: 'moved-to-drive',
        item: { id: 'itm_moved_out', name: 'Moved.md', kind: 'file' },
        resolvedTarget: { kind: 'drive-file', appId: 'drive', id: 'itm_moved_out' },
      });
      // Hydration via stores.drive.fetchItem caches the moved item into SQLite asynchronously.
      await drainDriveStore();
      expect(await driveStore.readItem('itm_moved_out')).toMatchObject({
        id: 'itm_moved_out',
        name: 'Moved.md',
        path: '/Archive/Moved.md',
      });

      // Online-only fallback when driveStore is null still hydrates moved-out-of-Notes via apiClient.
      const movedToDriveOnlineOnly = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'itm_moved_out',
          canonicalPath: '/notes/itm_moved_out',
        },
        apiClient,
        queryClient,
        notesStore,
        driveStore: null,
        isOffline: false,
      });
      expect(movedToDriveOnlineOnly).toMatchObject({
        kind: 'moved-to-drive',
        item: { id: 'itm_moved_out', name: 'Moved.md', kind: 'file' },
        resolvedTarget: { kind: 'drive-file', appId: 'drive', id: 'itm_moved_out' },
      });

      const trashed = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'nte_trashed',
          canonicalPath: '/notes/nte_trashed',
        },
        apiClient,
        queryClient,
        notesStore,
        isOffline: false,
      });
      expect(trashed).toMatchObject({
        kind: 'trashed',
        trashView: 'notes',
        trashTitle: 'Old Retro',
        resolvedTarget: { view: 'trash' },
      });

      const deleted = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'nte_deleted',
          canonicalPath: '/notes/nte_deleted',
        },
        apiClient,
        queryClient,
        notesStore,
        isOffline: false,
      });
      expect(deleted).toEqual({
        kind: 'deleted',
        message: 'This note was deleted.',
      });

      // Locally staged `local_note_...` falls back to notesStore.readNoteForLinkLookup when not yet synced.
      const fakeStagingStore = {
        resolveServerId: jest.fn(async () => null),
      } as unknown as DurableNotesStagingStore;
      const localDraft = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'local_note_draft_1',
          canonicalPath: '/notes/local_note_draft_1',
        },
        apiClient,
        queryClient,
        notesStore,
        notesStagingStore: fakeStagingStore,
        isOffline: false,
      });
      expect(localDraft).toMatchObject({
        kind: 'live',
        noteId: 'local_note_draft_1',
        title: 'Queued Draft',
        parentId: 'fld_notes',
        relPath: 'Notes/Queued Draft.md',
      });
      expect(readLookupSpy).toHaveBeenCalledWith('local_note_draft_1', false);

      // Online SQLite-first onCachedHit paints from notesStore.readNoteForLinkLookup before server resolves.
      const cachedHits: string[] = [];
      const cachedNetworkErrClient = createFakeApiClient({
        post: async () => {
          throw new Error('network down');
        },
      });
      const netFallback = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'nte_cached',
          canonicalPath: '/notes/nte_cached',
        },
        apiClient: cachedNetworkErrClient,
        notesStore,
        isOffline: false,
        onCachedHit: (hit) => cachedHits.push(hit.noteId),
      });
      expect(cachedHits).toEqual(['nte_cached']);
      expect(netFallback).toMatchObject({
        kind: 'cached-offline',
        noteId: 'nte_cached',
        title: 'Offline Handbook',
      });

      const offlineHit = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'nte_cached',
          canonicalPath: '/notes/nte_cached',
        },
        notesStore,
        isOffline: true,
      });
      expect(offlineHit).toMatchObject({
        kind: 'cached-offline',
        noteId: 'nte_cached',
        title: 'Offline Handbook',
        parentId: 'fld_notes',
        relPath: 'Notes/Offline Handbook.md',
      });
      expect(readLookupSpy).toHaveBeenCalledWith('nte_cached', false);

      // Offline wikilink selects the newest-modified matching Note via notesStore.readNoteForLinkLookup.
      const offlineWikilink = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'offline handbook.md',
          wikilinkTarget: 'offline handbook.md',
          canonicalPath: '/notes/offline%20handbook.md',
        },
        notesStore,
        isOffline: true,
      });
      expect(offlineWikilink).toMatchObject({
        kind: 'cached-offline',
        noteId: 'nte_cached',
        title: 'Offline Handbook',
        parentId: 'fld_notes',
      });
      expect(readLookupSpy).toHaveBeenCalledWith('offline handbook.md', true);

      const offlineMiss = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'nte_uncached',
          canonicalPath: '/notes/nte_uncached',
        },
        notesStore,
        isOffline: true,
      });
      expect(offlineMiss).toEqual({
        kind: 'offline-unavailable',
        message: "Can't open this offline",
      });

      // Missing notesStore offline degrades cleanly without throwing.
      const noStoreOffline = await resolveNoteOverlayTarget({
        target: {
          kind: 'note',
          appId: 'notes',
          id: 'nte_cached',
          canonicalPath: '/notes/nte_cached',
        },
        notesStore: null,
        isOffline: true,
      });
      expect(noStoreOffline).toEqual({
        kind: 'offline-unavailable',
        message: "Can't open this offline",
      });
    } finally {
      await drainNotesStore();
      await drainDriveStore();
      await opened.store.close();
      await rm(dir, { recursive: true, force: true });
      queryClient.clear();
    }
  });

  it('resolves live Drive files & folders, moved-to-Notes, trashed, deleted, 404-evicted, and offline-cached Drive targets through stores.drive', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-link-drive-'));
    const opened = await openCacheDatabase({
      driver: createNodeSqliteDriver(),
      dbPath: path.join(dir, 'cache.db'),
    });

    const apiClient = createFakeApiClient({
      get: async (routePath, init) => {
        const params = (
          init as { params?: { path?: { id?: string }; query?: { show_hidden?: boolean } } }
        )?.params;
        const id = params?.path?.id;
        if (routePath === '/api/v1/drive/items/{id}' && id === 'drv_pdf') {
          return {
            response: { status: 200, ok: true },
            data: {
              id: 'drv_pdf',
              name: 'Spec.pdf',
              path: '/Docs/Spec.pdf',
              kind: 'file',
              mime_type: 'application/pdf',
              size_bytes: 2048,
              modified_at: '2026-12-20T12:00:00Z',
              starred: false,
              hidden: false,
              etag: '"e-pdf"',
              write_etag: '"we-pdf"',
              explicit_tags: ['specs'],
              tags: ['specs'],
              parent_id: 'fld_docs',
            },
          };
        }
        if (routePath === '/api/v1/drive/items/{id}' && id === 'fld_design') {
          return {
            response: { status: 200, ok: true },
            data: {
              id: 'fld_design',
              name: 'Design Assets',
              path: '/Design Assets',
              kind: 'folder',
              size_bytes: 0,
              modified_at: '2026-12-20T12:00:00Z',
              starred: true,
              hidden: false,
              etag: '"e-fld"',
              item_count: 4,
              has_subfolders: true,
            },
          };
        }
        if (routePath === '/api/v1/drive/items/{id}' && id === 'drv_hidden_live') {
          if (!params?.query?.show_hidden) {
            return { response: { status: 404, ok: false }, error: { status: 404 } };
          }
          return {
            response: { status: 200, ok: true },
            data: {
              id: 'drv_hidden_live',
              name: '.env.example',
              path: '/.env.example',
              kind: 'file',
              size_bytes: 120,
              modified_at: '2026-12-20T12:00:00Z',
              starred: false,
              hidden: true,
              etag: '"e-hid"',
            },
          };
        }
        if (routePath === '/api/v1/drive/items/{id}' && id === 'drv_neterr') {
          throw new TypeError('Network request failed');
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
      post: async (routePath, init) => {
        const body = (init as { body?: { kind?: string; target_id?: string } })?.body;
        if (routePath === '/api/v1/notes/resolve-item-link' && body?.kind === 'file') {
          if (body.target_id === 'drv_pdf') {
            // Go omits `is_folder` and `in_note_folder` (`omitempty`) when false.
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'file',
                target_id: 'drv_pdf',
                title: 'Spec.pdf',
                canonical_uri: 'outpost-item://file/drv_pdf',
                parent_id: 'fld_docs',
                rel_path: 'Docs/Spec.pdf',
              },
            };
          }
          if (body.target_id === 'fld_design') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'file',
                target_id: 'fld_design',
                title: 'Design Assets',
                canonical_uri: 'outpost-item://file/fld_design',
                is_folder: true,
                rel_path: 'Design Assets',
              },
            };
          }
          if (body.target_id === 'drv_hidden_live') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'file',
                target_id: 'drv_hidden_live',
                title: '.env.example',
                canonical_uri: 'outpost-item://file/drv_hidden_live',
                hidden: true,
                rel_path: '.env.example',
              },
            };
          }
          if (body.target_id === 'drv_now_note') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'file',
                target_id: 'drv_now_note',
                title: 'Architecture Notes',
                canonical_uri: 'outpost-item://file/drv_now_note',
                parent_id: 'fld_notes',
                in_note_folder: true,
                rel_path: 'Notes/Architecture Notes.md',
              },
            };
          }
          if (body.target_id === 'fld_trashed') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'trashed',
                kind: 'file',
                target_id: 'fld_trashed',
                title: 'Old Folder',
                canonical_uri: 'outpost-item://file/fld_trashed',
                is_folder: true,
              },
            };
          }
          if (body.target_id === 'drv_gone') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'deleted',
                kind: 'file',
                target_id: 'drv_gone',
                title: '',
                canonical_uri: 'outpost-item://file/drv_gone',
              },
            };
          }
          if (body.target_id === 'drv_stale_404') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'file',
                target_id: 'drv_stale_404',
                title: 'Deleted Midflight.txt',
                canonical_uri: 'outpost-item://file/drv_stale_404',
                rel_path: 'Deleted Midflight.txt',
              },
            };
          }
          if (body.target_id === 'drv_neterr') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'file',
                target_id: 'drv_neterr',
                title: 'Offline Fallback.txt',
                canonical_uri: 'outpost-item://file/drv_neterr',
                rel_path: 'Offline Fallback.txt',
              },
            };
          }
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      },
    });

    const { driveStore, drain: drainDriveStore } = createTestDriveStore(opened.store, apiClient);

    try {
      // Seed bulk + search items to verify readItem precedence and search-only fallback.
      await driveStore.upsertCachedItems([
        {
          id: 'drv_bulk_rich',
          parent_id: 'fld_docs',
          kind: 'file',
          name: 'RichBulk.pdf',
          path: '/Docs/RichBulk.pdf',
          mime_type: 'application/pdf',
          size_bytes: 4096,
          starred: true,
          hidden: false,
          tags: ['work'],
          explicit_tags: ['work'],
          write_etag: '"we-rich"',
          modified_at: '2026-12-20T11:00:00Z',
        },
        {
          id: 'drv_stale_404',
          kind: 'file',
          name: 'Deleted Midflight.txt',
          path: '/Deleted Midflight.txt',
          size_bytes: 16,
          starred: false,
          hidden: false,
          modified_at: '2026-12-20T09:00:00Z',
        },
        {
          id: 'drv_neterr',
          kind: 'file',
          name: 'Offline Fallback.txt',
          path: '/Offline Fallback.txt',
          size_bytes: 32,
          starred: false,
          hidden: false,
          modified_at: '2026-12-20T09:00:00Z',
        },
      ]);
      await opened.store.withTransaction(async (tx) => {
        await upsertDriveSearchItemsTx(tx, [
          {
            id: 'drv_bulk_rich',
            parent_id: 'fld_stale',
            kind: 'file',
            name: 'StaleSearchRow.pdf',
            path: '/Stale/StaleSearchRow.pdf',
            mime_type: 'application/pdf',
            size_bytes: 1,
            starred: false,
            hidden: false,
            tags: [],
            modified_at: '2026-12-19T00:00:00Z',
            write_etag: '"e-stale"',
          },
          {
            id: 'drv_offline_file',
            parent_id: 'fld_docs',
            kind: 'file',
            name: 'Offline.txt',
            path: '/Docs/Offline.txt',
            mime_type: 'text/plain',
            size_bytes: 64,
            starred: false,
            hidden: false,
            tags: [],
            modified_at: '2026-12-20T09:00:00Z',
            write_etag: '"e-off"',
          },
        ]);
      });

      // 1) Online hydration via stores.drive.fetchItem caches rich metadata into SQLite asynchronously.
      const liveFile = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_pdf',
          canonicalPath: '/drive/files/drv_pdf',
        },
        apiClient,
        queryClient,
        driveStore,
        isOffline: false,
      });
      expect(liveFile).toMatchObject({
        kind: 'live',
        isFolder: false,
        item: { id: 'drv_pdf', name: 'Spec.pdf', write_etag: '"we-pdf"' },
        resolvedTarget: { kind: 'drive-file', appId: 'drive', id: 'drv_pdf', parentId: 'fld_docs' },
      });
      await drainDriveStore();
      expect(await driveStore.readItem('drv_pdf')).toMatchObject({
        id: 'drv_pdf',
        name: 'Spec.pdf',
        write_etag: '"we-pdf"',
        mime_type: 'application/pdf',
        explicit_tags: ['specs'],
      });

      const liveFolder = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'fld_design',
          canonicalPath: '/drive/files/fld_design',
        },
        apiClient,
        queryClient,
        driveStore,
        isOffline: false,
      });
      expect(liveFolder).toMatchObject({
        kind: 'live',
        isFolder: true,
        item: { id: 'fld_design', kind: 'folder', name: 'Design Assets' },
        resolvedTarget: { kind: 'drive-file', appId: 'drive', id: 'fld_design', isFolder: true },
      });

      // Hidden item forwards showHidden: true into stores.drive.fetchItem.
      const hiddenFile = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_hidden_live',
          canonicalPath: '/drive/files/drv_hidden_live',
        },
        apiClient,
        queryClient,
        driveStore,
        isOffline: false,
      });
      expect(hiddenFile).toMatchObject({
        kind: 'live',
        hidden: true,
        item: { id: 'drv_hidden_live', name: '.env.example', hidden: true },
      });

      const resolvedAsNote = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_now_note',
          canonicalPath: '/drive/files/drv_now_note',
        },
        apiClient,
        queryClient,
        driveStore,
        isOffline: false,
      });
      expect(resolvedAsNote).toMatchObject({
        kind: 'resolved-as-note',
        noteId: 'drv_now_note',
        title: 'Architecture Notes',
        resolvedTarget: { kind: 'note', appId: 'notes', id: 'drv_now_note' },
      });

      const trashedFolder = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'fld_trashed',
          canonicalPath: '/drive/files/fld_trashed',
        },
        apiClient,
        queryClient,
        driveStore,
        isOffline: false,
      });
      expect(trashedFolder).toMatchObject({
        kind: 'trashed',
        trashView: 'drive',
        isFolder: true,
        message: 'This folder is in Trash.',
        resolvedTarget: { view: 'trash', isFolder: true },
      });

      const deletedFile = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_gone',
          canonicalPath: '/drive/files/drv_gone',
        },
        apiClient,
        queryClient,
        driveStore,
        isOffline: false,
      });
      expect(deletedFile).toEqual({
        kind: 'deleted',
        message: 'This file was deleted.',
      });

      // Confirmed 404 on fetchItem evicts stale cached item via stores.drive.fetchItem.
      const evictedOn404 = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_stale_404',
          canonicalPath: '/drive/files/drv_stale_404',
        },
        apiClient,
        queryClient,
        driveStore,
        isOffline: false,
      });
      expect(evictedOn404).toEqual({
        kind: 'deleted',
        message: 'This file was deleted.',
      });
      await drainDriveStore();
      expect(await driveStore.readItem('drv_stale_404')).toBeNull();

      // Network error on fetchItem falls back cleanly to stores.drive.readItem.
      const netErrFallback = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_neterr',
          canonicalPath: '/drive/files/drv_neterr',
        },
        apiClient,
        driveStore,
        isOffline: false,
      });
      expect(netErrFallback).toMatchObject({
        kind: 'cached-offline',
        item: { id: 'drv_neterr', name: 'Offline Fallback.txt' },
      });

      // 2) Offline lookup via stores.drive.readItem prefers richer drive_cached_items over drive_search_items.
      const offlineRichHit = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_bulk_rich',
          canonicalPath: '/drive/files/drv_bulk_rich',
        },
        driveStore,
        isOffline: true,
      });
      expect(offlineRichHit).toMatchObject({
        kind: 'cached-offline',
        isFolder: false,
        item: {
          id: 'drv_bulk_rich',
          name: 'RichBulk.pdf',
          parent_id: 'fld_docs',
          write_etag: '"we-rich"',
          explicit_tags: ['work'],
        },
      });

      // Search-only fallback row still resolves offline through stores.drive.readItem.
      const offlineHit = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_offline_file',
          canonicalPath: '/drive/files/drv_offline_file',
        },
        driveStore,
        isOffline: true,
      });
      expect(offlineHit).toMatchObject({
        kind: 'cached-offline',
        isFolder: false,
        item: { id: 'drv_offline_file', name: 'Offline.txt', parent_id: 'fld_docs' },
      });

      const offlineMiss = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_uncached',
          canonicalPath: '/drive/files/drv_uncached',
        },
        driveStore,
        isOffline: true,
      });
      expect(offlineMiss).toEqual({
        kind: 'offline-unavailable',
        message: "Can't open this offline",
      });

      // 3) Online SQLite-first onCachedHit fires immediately from stores.drive.readItem.
      const cachedHits: string[] = [];
      await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_pdf',
          canonicalPath: '/drive/files/drv_pdf',
        },
        apiClient,
        driveStore,
        isOffline: false,
        onCachedHit: (hit) => cachedHits.push(hit.item.id),
      });
      expect(cachedHits).toEqual(['drv_pdf']);

      // 4) Online-only apiClient fallback when driveStore is null/absent still hydrates cleanly.
      queryClient.clear();
      const onlineOnlyFallback = await resolveDriveOverlayTarget({
        target: {
          kind: 'drive-file',
          appId: 'drive',
          id: 'drv_pdf',
          canonicalPath: '/drive/files/drv_pdf',
        },
        apiClient,
        queryClient,
        driveStore: null,
        isOffline: false,
      });
      expect(onlineOnlyFallback).toMatchObject({
        kind: 'live',
        isFolder: false,
        item: { id: 'drv_pdf', name: 'Spec.pdf' },
      });
    } finally {
      await drainDriveStore();
      await opened.store.close();
      await rm(dir, { recursive: true, force: true });
      queryClient.clear();
    }
  });
});

describe('link-router instance origin parsing, validation, web routes, and URL builder (#1238)', () => {
  it('normalizes valid instance origins and rejects malformed, userinfo, non-http, or path-bearing values', () => {
    expect(normalizeInstanceOrigin('https://Outpost.Example.COM:443/')).toBe(
      'https://outpost.example.com',
    );
    expect(normalizeInstanceOrigin('https://outpost.example.com:8443')).toBe(
      'https://outpost.example.com:8443',
    );
    expect(normalizeInstanceOrigin('http://localhost:8080/')).toBe('http://localhost:8080');

    for (const invalid of [
      '',
      '   ',
      null,
      undefined,
      'javascript:alert(1)',
      'com.tumbleweedlabs.outpost://open',
      'https://user:pass@outpost.example.com',
      'https://outpost.example.com/mail',
      'https://outpost.example.com/?a=1',
      'https://outpost.example.com/#frag',
      'not-a-url',
    ]) {
      expect(normalizeInstanceOrigin(invalid)).toBeNull();
    }
  });

  it('parses and round-trips instance origin on com.tumbleweedlabs.outpost(.dev)://open URLs', () => {
    const parsed = parseOutpostLink(
      'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2FOutpost.Example.com%2F&path=%2Ftasks%2FT-42',
    );
    expect(parsed).toEqual({
      type: 'workspace-item',
      built: true,
      rawUrl:
        'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2FOutpost.Example.com%2F&path=%2Ftasks%2FT-42',
      instanceOrigin: 'https://outpost.example.com',
      target: {
        kind: 'task',
        appId: 'tasks',
        id: 'T-42',
        canonicalPath: '/tasks/T-42',
      },
    });

    if (parsed?.type === 'workspace-item') {
      expect(
        buildOutpostOpenUrl(parsed.target, {
          instanceUrl: 'https://outpost.example.com/',
        }),
      ).toBe(
        'com.tumbleweedlabs.outpost://open?path=%2Ftasks%2FT-42&instance=https%3A%2F%2Foutpost.example.com',
      );
      expect(
        buildOutpostOpenUrl('/mail/threads/thr_7', {
          scheme: 'com.tumbleweedlabs.outpost.dev',
          instanceUrl: 'https://dev.example.com:8443/',
        }),
      ).toBe(
        'com.tumbleweedlabs.outpost.dev://open?path=%2Fmail%2Fthreads%2Fthr_7&instance=https%3A%2F%2Fdev.example.com%3A8443',
      );
    }

    // Rejects deep links with malformed or unsafe instance origin values
    expect(
      parseOutpostLink(
        'com.tumbleweedlabs.outpost://open?path=%2Ftasks%2FT-42&instance=https%3A%2F%2Fevil.test%2Fextra',
      ),
    ).toBeNull();
    expect(
      parseOutpostLink(
        'com.tumbleweedlabs.outpost://open?path=%2Ftasks%2FT-42&instance=javascript%3Aalert(1)',
      ),
    ).toBeNull();
  });

  it('validates link instance origin against signed-in Instance origin', () => {
    expect(validateLinkInstanceOrigin(undefined, 'https://outpost.example.com')).toEqual({
      valid: true,
    });
    expect(
      validateLinkInstanceOrigin('https://outpost.example.com', 'https://OUTPOST.EXAMPLE.COM:443/'),
    ).toEqual({ valid: true });
    expect(validateLinkInstanceOrigin('https://outpost.example.com', null)).toEqual({
      valid: false,
      reason: 'signed_out',
      expectedOrigin: 'https://outpost.example.com',
    });
    expect(
      validateLinkInstanceOrigin('https://other.example.com', 'https://outpost.example.com'),
    ).toEqual({
      valid: false,
      reason: 'instance_mismatch',
      expectedOrigin: 'https://other.example.com',
      actualOrigin: 'https://outpost.example.com',
    });
  });

  it('parses web query item routes (/contacts?contact=, /drive?file=/preview=/folder=) and Workspace App roots while rejecting /s/<token>', () => {
    expect(parseWorkspacePath('/contacts?contact=cnt_12')).toEqual({
      kind: 'contact',
      appId: 'contacts',
      id: 'cnt_12',
      canonicalPath: '/contacts/cnt_12',
    });
    expect(parseWorkspacePath('/drive?file=drv_9')).toEqual({
      kind: 'drive-file',
      appId: 'drive',
      id: 'drv_9',
      canonicalPath: '/drive/files/drv_9',
    });
    expect(parseWorkspacePath('/drive?preview=drv_10')).toEqual({
      kind: 'drive-file',
      appId: 'drive',
      id: 'drv_10',
      canonicalPath: '/drive/files/drv_10',
    });
    expect(parseWorkspacePath('/drive?folder=fld_3')).toEqual({
      kind: 'drive-file',
      appId: 'drive',
      id: 'fld_3',
      isFolder: true,
      canonicalPath: '/drive/folders/fld_3',
    });

    // App-root Workspace paths from Smart App Banner / Android handoff
    expect(
      parseOutpostLink(
        'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2Foutpost.example.com&path=%2Fmail%3Fview%3Dfollow_ups',
      ),
    ).toEqual({
      type: 'workspace-app',
      appId: 'email',
      view: 'follow_ups',
      canonicalPath: '/mail?view=follow_ups',
      instanceOrigin: 'https://outpost.example.com',
      rawUrl:
        'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2Foutpost.example.com&path=%2Fmail%3Fview%3Dfollow_ups',
    });
    expect(
      parseOutpostLink(
        'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2Foutpost.example.com&path=%2Fcalendar',
      ),
    ).toEqual({
      type: 'workspace-app',
      appId: 'calendar',
      canonicalPath: '/calendar',
      instanceOrigin: 'https://outpost.example.com',
      rawUrl:
        'com.tumbleweedlabs.outpost://open?instance=https%3A%2F%2Foutpost.example.com&path=%2Fcalendar',
    });

    // Public Share Links and non-Workspace paths are never parsed as Workspace routes
    expect(parseOutpostLink('/s/abc123token')).toBeNull();
    expect(
      parseOutpostLink('com.tumbleweedlabs.outpost://open?path=%2Fs%2Fabc123token'),
    ).toBeNull();
    expect(parseOutpostLink('/settings/mail')).toBeNull();
  });
});
