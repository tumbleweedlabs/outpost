import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { requireData, type components } from '@outpost/api-client';

import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import {
  MOBILE_CAPABILITIES,
  supportsCalendarLocationSuggestions,
  supportsCalendarRsvpV2,
} from '../../src/auth/capabilities';
import type {
  AuthSessionState,
  ForegroundAppState,
  RefreshTokenResult,
} from '../../src/core/contracts';
import {
  CALENDAR_PENDING_ACTIONS,
  CALENDAR_QUEUE_ERROR_CODES,
  CalendarResponseCapabilityRequiredError,
  CalendarRsvpV2CapabilityRequiredError,
  OnlineOnlyCalendarActionError,
  canQueueCalendarEventResponse,
  confirmForegroundAttendeeNotification,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  enqueueCalendarEventCreate,
  enqueueCalendarEventDelete,
  enqueueCalendarEventPatch,
  enqueueCalendarEventResponse,
  enqueueSingleEventInvitationReply,
  getCalendarResponseCapabilityNotice,
  isValidUuid,
  registerCalendarReplayRules,
  registerMailReplayRules,
  type CalendarEventRespondPayload,
} from '../../src/queue';
import {
  CacheProjectionError,
  createDurableMailStagingStore,
  createDurableWave2StagingStore,
  openMobileStorage,
} from '../../src/storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import {
  connectMobileSseStream,
  type SyncAuthSession,
  type SyncClock,
  type SyncTimerHandle,
} from '../../src/sync';
import {
  connectFakeMailAccount,
  createTempMobileStorageRoots,
  startTestOutpostServer,
  type FakeMailSmtpMessage,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

function createManualClock(initialMs = Date.now()) {
  let currentMs = initialMs;
  let nextId = 1;
  const timers = new Map<number, { runAt: number; callback: () => void }>();

  const clock: SyncClock = {
    now: () => currentMs,
    nowIso: () => new Date(currentMs).toISOString(),
    setTimeout: (callback, delayMs) => {
      const id = nextId++;
      timers.set(id, { runAt: currentMs + Math.max(0, delayMs), callback });
      return id as unknown as SyncTimerHandle;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as unknown as number);
    },
  };

  return {
    clock,
    advanceMs(ms: number) {
      currentMs += ms;
    },
  };
}

function createSignedInAuthSession(
  baseUrl: string,
  session: TestMobileSession,
  capabilities: readonly string[] = [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY],
): SyncAuthSession {
  const bridge = createMemoryAuthStoreBridge({
    initialInstallMarker: true,
    initialRecord: {
      instanceUrl: baseUrl,
      clientId: 'outpost-mobile',
      familyId: session.familyId,
      refreshToken: session.refreshToken,
      accessToken: session.accessToken,
      accessExpiresAt: new Date(Date.now() + session.expiresIn * 1000).toISOString(),
      pendingAttemptId: null,
    },
  });

  let state: AuthSessionState = {
    status: 'signed_in',
    instanceUrl: baseUrl,
    familyId: session.familyId,
    userId: session.userId,
    protocolStatus: 'compatible',
    capabilities,
  };

  return {
    get state() {
      return state;
    },
    async getAccessToken() {
      const read = await bridge.readCredentials();
      return read.status === 'ok' ? read.record.accessToken : null;
    },
    async refreshSession(options): Promise<RefreshTokenResult> {
      const result = await bridge.refresh({
        force: options?.force ?? true,
        staleAccessToken: options?.staleAccessToken ?? null,
        protocolRevision: 1,
      });
      if (result.status === 'ok') {
        return {
          status: 'ok',
          accessToken: result.accessToken,
          accessExpiresAt: result.accessExpiresAt,
        };
      }
      return {
        status: 'transient_error',
        error: new Error(result.status),
      };
    },
    async signOut() {
      await bridge.clearCredentials();
      state = { status: 'signed_out', reason: 'user_sign_out' };
    },
  };
}

/**
 * Triggers a Mail Account sync and waits event-driven over the live Mail SSE stream
 * until `predicate` returns a non-null result, with zero sleeps or fixed deadlines.
 */
async function syncAccountAndWaitFor<T>(
  server: TestOutpostServer,
  session: TestMobileSession,
  accountId: string,
  predicate: () => Promise<T | null>,
  signal?: AbortSignal,
): Promise<T> {
  const streamAbort = new AbortController();
  const combinedSignal = signal
    ? AbortSignal.any([signal, streamAbort.signal])
    : streamAbort.signal;

  let settled = false;
  let checking = false;
  let recheckQueued = false;
  let resolveFound!: (value: T) => void;
  let rejectFound!: (error: unknown) => void;
  const foundPromise = new Promise<T>((resolve, reject) => {
    resolveFound = resolve;
    rejectFound = reject;
  });

  const finishSuccess = (value: T) => {
    if (settled) {
      return;
    }
    settled = true;
    streamAbort.abort();
    resolveFound(value);
  };

  const finishError = (error: unknown) => {
    if (settled) {
      return;
    }
    settled = true;
    streamAbort.abort();
    rejectFound(error);
  };

  const check = () => {
    if (settled) {
      return;
    }
    if (checking) {
      recheckQueued = true;
      return;
    }
    checking = true;
    void (async () => {
      try {
        for (;;) {
          recheckQueued = false;
          if (settled) {
            return;
          }
          const result = await predicate();
          if (result !== null) {
            finishSuccess(result);
            return;
          }
          if (!recheckQueued) {
            return;
          }
        }
      } catch (error) {
        finishError(error);
      } finally {
        checking = false;
      }
    })();
  };

  let syncTriggered = false;
  const streamPromise = connectMobileSseStream({
    instanceUrl: server.baseUrl,
    accessToken: session.accessToken,
    signal: combinedSignal,
    pillars: ['mail'],
    onOpen() {
      if (!syncTriggered) {
        syncTriggered = true;
        void session.apiClient
          .POST('/api/v1/mail/accounts/{id}/sync', {
            params: { path: { id: accountId } },
          })
          .then((res) => {
            if (res.response.status !== 202) {
              finishError(
                new Error(
                  `POST /api/v1/mail/accounts/${accountId}/sync failed (${res.response.status})`,
                ),
              );
              return;
            }
            check();
          })
          .catch(finishError);
      } else {
        check();
      }
    },
    onEvent() {
      check();
    },
  }).then(
    (outcome) => {
      if (!settled) {
        finishError(
          new Error(
            `Mail SSE stream ended before condition met (${outcome.kind}):\n${server.logs()}`,
          ),
        );
      }
    },
    (error) => {
      finishError(error);
    },
  );

  try {
    return await foundPromise;
  } finally {
    streamAbort.abort();
    await streamPromise;
  }
}

/**
 * Waits event-driven over the live Mail SSE stream until `fakeMail.smtpMessages()`
 * reaches at least `expectedCount` AND no pending Mail Outbox rows remain.
 */
async function waitForSmtpCountSettled(
  server: TestOutpostServer,
  session: TestMobileSession,
  expectedCount: number,
  signal?: AbortSignal,
): Promise<FakeMailSmtpMessage[]> {
  assert.ok(server.fakeMail, 'expected fakeMail server');
  const fakeMail = server.fakeMail;
  const streamAbort = new AbortController();
  const combinedSignal = signal
    ? AbortSignal.any([signal, streamAbort.signal])
    : streamAbort.signal;

  let settled = false;
  let checking = false;
  let recheckQueued = false;
  let resolveMessages!: (messages: FakeMailSmtpMessage[]) => void;
  let rejectMessages!: (error: unknown) => void;
  const promise = new Promise<FakeMailSmtpMessage[]>((resolve, reject) => {
    resolveMessages = resolve;
    rejectMessages = reject;
  });

  const finishSuccess = (messages: FakeMailSmtpMessage[]) => {
    if (settled) {
      return;
    }
    settled = true;
    streamAbort.abort();
    resolveMessages(messages);
  };

  const finishError = (error: unknown) => {
    if (settled) {
      return;
    }
    settled = true;
    streamAbort.abort();
    rejectMessages(error);
  };

  const check = () => {
    if (settled) {
      return;
    }
    if (checking) {
      recheckQueued = true;
      return;
    }
    checking = true;
    void (async () => {
      try {
        for (;;) {
          recheckQueued = false;
          if (settled) {
            return;
          }
          const [messages, outboxRes] = await Promise.all([
            fakeMail.smtpMessages(),
            session.apiClient.GET('/api/v1/mail/outbox'),
          ]);
          const pendingOutbox = outboxRes.data?.items ?? [];
          if (messages.length >= expectedCount && pendingOutbox.length === 0) {
            finishSuccess(messages);
            return;
          }
          if (!recheckQueued) {
            return;
          }
        }
      } catch (error) {
        finishError(error);
      } finally {
        checking = false;
      }
    })();
  };

  const streamPromise = connectMobileSseStream({
    instanceUrl: server.baseUrl,
    accessToken: session.accessToken,
    signal: combinedSignal,
    pillars: ['mail'],
    onOpen() {
      check();
    },
    onEvent() {
      check();
    },
  }).then(
    (outcome) => {
      if (!settled) {
        finishError(
          new Error(
            `Mail SSE stream ended waiting for SMTP count ${expectedCount} (${outcome.kind})`,
          ),
        );
      }
    },
    (error) => {
      finishError(error);
    },
  );

  try {
    return await promise;
  } finally {
    streamAbort.abort();
    await streamPromise;
  }
}

function buildSingleEventInviteRawEmail(params: {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly messageId: string;
  readonly uid: string;
}): string {
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Outpost Wave2 Integration Test//EN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    `UID:${params.uid}`,
    'DTSTAMP:20261220T060000Z',
    'SEQUENCE:0',
    'DTSTART:20270715T150000Z',
    'DTEND:20270715T160000Z',
    `SUMMARY:${params.subject}`,
    `ORGANIZER;CN=Organizer:mailto:${params.from}`,
    `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${params.to}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  return [
    `From: Organizer <${params.from}>`,
    `To: Alice <${params.to}>`,
    `Subject: ${params.subject}`,
    'Date: Sun, 20 Dec 2026 06:00:00 +0000',
    `Message-ID: <${params.messageId}>`,
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="cal-rsvp-alt"',
    '',
    '--cal-rsvp-alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Please respond to this calendar invitation.',
    '--cal-rsvp-alt',
    'Content-Type: text/calendar; charset=utf-8; method=REQUEST',
    '',
    ics,
    '--cal-rsvp-alt--',
    '',
  ].join('\r\n');
}

describe('Wave 2 Calendar Pending Changes integration against live outpost + outpost-fakemail (#1113)', () => {
  it('replays single non-recurring create (Idempotency-Key), chained field-delta PATCH (412 LWW preserving server edits), delete (404 clean success), and non-blocking 404 PATCH Sync issue', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'cal-crud-replay@example.test',
      username: 'calcrudreplay',
    });
    const cal = requireData(
      await session.apiClient.POST('/api/v1/calendars', {
        body: { name: 'Personal', color: '#2563eb' },
      }),
    );

    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const stagingStore = createDurableWave2StagingStore({
      durableStore: storage.durable,
    });
    const registry = createPendingChangesRegistry();
    registerCalendarReplayRules(registry, {
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY],
    });

    let createAttempts = 0;
    const seenCreateKeys: string[] = [];
    let saw412Patch = false;
    const flakyFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.pathname === '/api/v1/calendar/events') {
        createAttempts += 1;
        const key = new Headers(init?.headers).get('Idempotency-Key');
        assert.ok(key && isValidUuid(key), 'Expected valid UUID Idempotency-Key on event create');
        seenCreateKeys.push(key);
        const resp = await fetch(input, init);
        if (createAttempts === 1) {
          assert.equal(resp.status, 201);
          // Simulate dropped TCP connection AFTER server committed the create!
          throw new Error('simulated mid-flight drop after calendar event create');
        }
        return resp;
      }
      const resp = await fetch(input, init);
      if (method === 'PATCH' && resp.status === 412) {
        saw412Patch = true;
      }
      return resp;
    };

    const clock = createManualClock();
    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      fetchImpl: flakyFetch,
      clock: clock.clock,
    });
    t.after(() => engine.stop());

    // Verify recurring create is rejected before touching durable.db.
    await assert.rejects(
      () =>
        enqueueCalendarEventCreate(engine, stagingStore, {
          event: {
            calendar_id: cal.id,
            summary: 'Weekly sync',
            start: '2027-07-10T09:00:00',
            end: '2027-07-10T09:30:00',
            // @ts-expect-error verifying online-only recurring guard at runtime
            recurrence: { frequency: 'weekly' },
          },
        }),
      (err: unknown) => err instanceof OnlineOnlyCalendarActionError,
    );

    // 1. Offline create + chained field-delta PATCH on same localEventId.
    const createdQueue = await enqueueCalendarEventCreate(engine, stagingStore, {
      localEventId: 'local_evt_int_1',
      event: {
        calendar_id: cal.id,
        summary: 'Dentist appointment',
        start: '2027-07-20T10:00:00',
        end: '2027-07-20T11:00:00',
        timezone: 'UTC',
        description: 'Initial notes',
      },
    });
    await enqueueCalendarEventPatch(engine, stagingStore, {
      localEventId: createdQueue.localEventId,
      isRecurring: false,
      patch: { location: 'Suite 400' },
    });

    await engine.start();
    const afterDrop = await engine.flush();
    assert.equal(createAttempts, 1);
    assert.equal(afterDrop.counts.waitingRetry, 1);

    const afterRetry = await engine.flush({ ignoreBackoff: true });
    assert.equal(afterRetry.counts.total, 0);
    assert.equal(createAttempts, 2);
    assert.equal(seenCreateKeys[0], seenCreateKeys[1]);

    // Verify ZERO duplicate events on the server and both create + chained PATCH applied.
    const allEvents =
      requireData(await session.apiClient.GET('/api/v1/calendar/events')).items ?? [];
    assert.equal(allEvents.length, 1, 'Idempotent retry must not create duplicate events');
    const serverEventId = await stagingStore.resolveServerId('calendar_event', 'local_evt_int_1');
    assert.equal(serverEventId, allEvents[0]!.id);

    const docAfterCreate = requireData(
      await session.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: { path: { id: serverEventId! } },
      }),
    );
    assert.equal(docAfterCreate.summary, 'Dentist appointment');
    assert.equal(docAfterCreate.location, 'Suite 400');
    assert.equal(docAfterCreate.description, 'Initial notes');
    const staleEtag = docAfterCreate.etag;

    // 2. Concurrent edit on another device bumps ETag and updates `description`;
    // mobile queues field-delta PATCH updating ONLY `summary` with stale If-Match -> real 412 -> LWW!
    const desktopPatch = await session.apiClient.PATCH('/api/v1/calendar/events/{id}', {
      params: {
        path: { id: serverEventId! },
        header: { 'If-Match': staleEtag },
      },
      body: { description: 'Bring insurance card (edited on desktop)' },
    });
    assert.equal(desktopPatch.response.status, 200);
    const etagAfterDesktop = requireData(desktopPatch).etag;
    assert.notEqual(etagAfterDesktop, staleEtag);

    await enqueueCalendarEventPatch(engine, stagingStore, {
      serverEventId: serverEventId!,
      ifMatch: staleEtag,
      isRecurring: false,
      patch: { summary: 'Dentist (moved title offline)' },
    });
    const afterLww = await engine.flush();
    assert.equal(afterLww.counts.total, 0);
    assert.equal(
      saw412Patch,
      true,
      'Expected real 412 Precondition Failed before LWW re-read retry',
    );

    const docAfterLww = requireData(
      await session.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: { path: { id: serverEventId! } },
      }),
    );
    assert.equal(docAfterLww.summary, 'Dentist (moved title offline)');
    assert.equal(
      docAfterLww.description,
      'Bring insurance card (edited on desktop)',
      'Field-delta PATCH LWW must preserve untouched fields edited on another device',
    );
    assert.equal(docAfterLww.location, 'Suite 400');

    // 3. Delete event on server from another device, then queue offline DELETE with stale ETag
    // -> real 404 treated as clean success (zero Sync issues)!
    const delRes = await session.apiClient.DELETE('/api/v1/calendar/events/{id}', {
      params: {
        path: { id: serverEventId! },
        header: { 'If-Match': docAfterLww.etag },
      },
    });
    assert.equal(delRes.response.status, 204);

    await enqueueCalendarEventDelete(engine, stagingStore, {
      localEventId: 'local_evt_int_1',
      serverEventId: serverEventId!,
      ifMatch: docAfterLww.etag,
      isRecurring: false,
    });
    const afterDelete404 = await engine.flush();
    assert.equal(afterDelete404.counts.total, 0);
    assert.equal(afterDelete404.counts.failed, 0);
    assert.equal(await stagingStore.getEntityLink('calendar_event', 'local_evt_int_1'), null);

    // 4. PATCH on a deleted event routes to Sync issues (failed) WITHOUT blocking a second event create.
    await enqueueCalendarEventPatch(engine, stagingStore, {
      serverEventId: serverEventId!,
      ifMatch: docAfterLww.etag,
      isRecurring: false,
      patch: { summary: 'Edit on already-deleted event' },
    });
    await enqueueCalendarEventCreate(engine, stagingStore, {
      localEventId: 'local_evt_int_2',
      event: {
        calendar_id: cal.id,
        summary: 'Unblocked sibling event',
        start: '2027-07-21T14:00:00',
        end: '2027-07-21T15:00:00',
        timezone: 'UTC',
      },
    });
    const afterMixed = await engine.flush();
    assert.equal(afterMixed.counts.failed, 1);
    assert.equal(afterMixed.items[0]?.entityId, serverEventId);
    assert.equal(afterMixed.items[0]?.lastErrorCode, 'not_found');

    const siblingId = await stagingStore.resolveServerId('calendar_event', 'local_evt_int_2');
    assert.ok(siblingId, 'Unrelated event create must drain cleanly despite stuck 404 PATCH');
  });

  it('proves single-event RSVP capability-missing fallback, 412 re-read retry with new ETag and SAME Idempotency-Key, and exact-once organizer email', async (t) => {
    const server = await startTestOutpostServer({ fakeMail: true, signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const fakeMail = server.fakeMail!;
    const session = await server.bootstrapMobileSession({
      email: 'cal-rsvp-replay@example.test',
      username: 'calrsvpreplay',
    });

    // Verify the live server advertises calendar_response_idempotency identically on both endpoints.
    const metaRes = requireData(await session.apiClient.GET('/api/v1/meta'));
    const capsRes = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    assert.ok(
      metaRes.capabilities?.includes(MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY),
      'GET /api/v1/meta must advertise calendar_response_idempotency',
    );
    assert.ok(
      capsRes.capabilities?.includes(MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY),
      'GET /api/v1/me/capabilities must advertise calendar_response_idempotency',
    );

    const account = await connectFakeMailAccount(session, fakeMail);
    const cal = requireData(
      await session.apiClient.POST('/api/v1/calendars', {
        body: { name: 'Invites', color: '#16a34a' },
      }),
    );

    // Deliver a real single-event invitation and save it onto the local Calendar via tentative reply.
    await fakeMail.deliverMessage({
      subject: 'Architecture Review',
      body: '',
      raw: buildSingleEventInviteRawEmail({
        from: 'organizer@partner.example',
        to: fakeMail.username,
        subject: 'Architecture Review',
        messageId: 'cal-rsvp-1113@partner.example',
        uid: 'uid-arch-review-1113@partner.example',
      }),
    });

    const inviteMsg = await syncAccountAndWaitFor<components['schemas']['MailMessageSummary']>(
      server,
      session,
      account.id,
      async () => {
        const folders = await session.apiClient.GET('/api/v1/mail/folders', {
          params: { query: { account_id: account.id } },
        });
        const inbox = folders.data?.items?.find((f) => f.role === 'inbox');
        if (!inbox) {
          return null;
        }
        const res = await session.apiClient.GET('/api/v1/mail/messages', {
          params: { query: { folder_id: inbox.id } },
        });
        return res.data?.items?.find((m) => m.subject === 'Architecture Review') ?? null;
      },
      t.signal,
    );

    const savedInvite = requireData(
      await session.apiClient.POST('/api/v1/mail/messages/{id}/invitation/response', {
        params: { path: { id: inviteMsg.id } },
        body: { status: 'tentative', calendar_id: cal.id },
      }),
    );
    const eventId = savedInvite.invitation?.saved?.event_id;
    assert.ok(
      eventId,
      'Expected saved calendar event_id from initial tentative invitation response',
    );

    // Wait event-driven for the initial tentative organizer reply SMTP message to settle.
    const smtpAfterTentative = await waitForSmtpCountSettled(server, session, 1, t.signal);
    assert.equal(smtpAfterTentative.length, 1);

    const initialDoc = requireData(
      await session.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: { path: { id: eventId } },
      }),
    );
    const staleEtag = initialDoc.etag;

    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const stagingStore = createDurableWave2StagingStore({
      durableStore: storage.durable,
    });

    let activeCapabilities: string[] = [MOBILE_CAPABILITIES.MOBILE_OAUTH];
    const registry = createPendingChangesRegistry();
    registerCalendarReplayRules(registry, {
      stagingStore,
      getCapabilities: () => activeCapabilities,
    });

    const responseTrace: {
      readonly method: string;
      readonly path: string;
      readonly ifMatch: string | null;
      readonly idempotencyKey: string | null;
      readonly status: number;
    }[] = [];
    let droppedOnceAfterSuccess = false;

    const tracingFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      const resp = await fetch(input, init);
      if (url.pathname.startsWith(`/api/v1/calendar/events/${eventId}`)) {
        responseTrace.push({
          method,
          path: url.pathname,
          ifMatch: headers.get('If-Match'),
          idempotencyKey: headers.get('Idempotency-Key'),
          status: resp.status,
        });
      }
      if (
        method === 'POST' &&
        url.pathname === `/api/v1/calendar/events/${eventId}/response` &&
        resp.status === 200 &&
        !droppedOnceAfterSuccess
      ) {
        droppedOnceAfterSuccess = true;
        // Simulate mid-flight disconnect AFTER server persisted RSVP + queued organizer email!
        throw new Error('simulated mid-flight drop after idempotent RSVP 200');
      }
      return resp;
    };

    const clock = createManualClock();
    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      fetchImpl: tracingFetch,
      clock: clock.clock,
    });
    t.after(() => engine.stop());

    // Part A: Capability-missing fallback when calendar_response_idempotency is absent.
    assert.equal(canQueueCalendarEventResponse(activeCapabilities), false);
    assert.equal(
      getCalendarResponseCapabilityNotice(activeCapabilities),
      'Needs Outpost server 1.0.4 or later',
    );
    await assert.rejects(
      () =>
        enqueueCalendarEventResponse(engine, stagingStore, {
          serverEventId: eventId,
          status: 'accepted',
          ifMatch: staleEtag,
          isRecurring: false,
          capabilities: activeCapabilities,
        }),
      (err: unknown) =>
        err instanceof CalendarResponseCapabilityRequiredError &&
        err.notice === 'Needs Outpost server 1.0.4 or later',
    );

    const rsvpRecord = await enqueueCalendarEventResponse(engine, stagingStore, {
      serverEventId: eventId,
      status: 'accepted',
      ifMatch: staleEtag,
      isRecurring: false,
    });

    await engine.start();
    const gatedSnap = await engine.flush();
    assert.equal(gatedSnap.counts.waitingUser, 1);
    assert.equal(
      gatedSnap.items[0]?.lastErrorCode,
      CALENDAR_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_RESPONSE_IDEMPOTENCY,
    );
    assert.match(gatedSnap.items[0]?.lastError ?? '', /Needs Outpost server 1\.0\.4 or later/);
    assert.equal(
      responseTrace.length,
      0,
      'Must send ZERO HTTP requests when capability is missing',
    );

    // Part B: Another device edits the event (bumping ETag), capability is enabled,
    // and RSVP replays: 412 -> GET new ETag -> POST with new ETag & SAME Idempotency-Key
    // -> simulated drop -> retry with SAME Idempotency-Key -> exact-once organizer email!
    const bumpedDoc = requireData(
      await session.apiClient.PATCH('/api/v1/calendar/events/{id}', {
        params: { path: { id: eventId }, header: { 'If-Match': staleEtag } },
        body: { description: 'Updated agenda before mobile RSVP replayed' },
      }),
    );
    assert.notEqual(bumpedDoc.etag, staleEtag);

    activeCapabilities = [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY];
    await engine.retryItem(rsvpRecord.id);
    const afterDropSnap = await engine.flush();
    assert.equal(afterDropSnap.counts.waitingRetry, 1);

    const finalSnap = await engine.flush({ ignoreBackoff: true });
    assert.equal(finalSnap.counts.total, 0);

    // Verify exact wire sequence:
    // 1. POST /response with staleEtag + key -> 412
    // 2. GET /events/{id} -> 200 (fetches bumpedDoc.etag)
    // 3. POST /response with bumpedDoc.etag + SAME key -> 200 (dropped in transit)
    // 4. Retry POST /response with staleEtag + SAME key -> 200 (server idempotency replay!)
    assert.equal(responseTrace.length, 4);
    assert.deepEqual(
      responseTrace.map((r) => ({ method: r.method, status: r.status })),
      [
        { method: 'POST', status: 412 },
        { method: 'GET', status: 200 },
        { method: 'POST', status: 200 },
        { method: 'POST', status: 200 },
      ],
    );
    assert.equal(responseTrace[0]!.ifMatch, staleEtag);
    assert.equal(responseTrace[2]!.ifMatch, bumpedDoc.etag);
    assert.equal(responseTrace[0]!.idempotencyKey, rsvpRecord.idempotencyKey);
    assert.equal(responseTrace[2]!.idempotencyKey, rsvpRecord.idempotencyKey);
    assert.equal(responseTrace[3]!.idempotencyKey, rsvpRecord.idempotencyKey);

    const liveDoc = requireData(
      await session.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: { path: { id: eventId } },
      }),
    );
    assert.equal(liveDoc.participation, 'accepted');

    const smtpAll = await waitForSmtpCountSettled(server, session, 2, t.signal);
    assert.equal(
      smtpAll.length,
      2,
      'Expected exactly 1 new organizer email (total 2 with initial tentative) across 412 + idempotent retry',
    );
    assert.deepEqual([...smtpAll[1]!.to], ['organizer@partner.example']);
    assert.match(smtpAll[1]!.data, /METHOD:REPLY/);
    assert.match(smtpAll[1]!.data, /PARTSTAT=(?:3D)?ACCEPTED/);
  });

  it('holds notify_attendees edits strictly in waiting_user until foreground confirmation and preserves durable-before-cache crash safety', async (t) => {
    const server = await startTestOutpostServer({ fakeMail: true, signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const fakeMail = server.fakeMail!;
    const session = await server.bootstrapMobileSession({
      email: 'cal-notify-hold@example.test',
      username: 'calnotifyhold',
    });
    const account = await connectFakeMailAccount(session, fakeMail);
    const identities =
      requireData(await session.apiClient.GET('/api/v1/mail/identities')).items ?? [];
    const identity = identities.find((id) => id.account_id === account.id);
    assert.ok(identity, 'Expected default Sending Identity for connected Mail account');
    const cal = requireData(
      await session.apiClient.POST('/api/v1/calendars', {
        body: { name: 'Team', color: '#7c3aed' },
      }),
    );

    // Seed an existing local event with an external guest (created without emailing yet).
    const seededEvent = requireData(
      await session.apiClient.POST('/api/v1/calendar/events', {
        body: {
          calendar_id: cal.id,
          summary: 'Launch Planning',
          start: '2027-08-01T14:00:00',
          end: '2027-08-01T15:00:00',
          timezone: 'UTC',
          location: 'Room 1',
          attendees: ['bob@external.example'],
        },
      }),
    );

    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const stagingStore = createDurableWave2StagingStore({
      durableStore: storage.durable,
    });
    let appState: ForegroundAppState = 'background';
    const registry = createPendingChangesRegistry();
    registerCalendarReplayRules(registry, {
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY],
      getAppState: () => appState,
    });

    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
    });
    t.after(() => engine.stop());

    // 1. Offline edit with notify_attendees (external guest).
    const guestEdit = await enqueueCalendarEventPatch(engine, stagingStore, {
      serverEventId: seededEvent.id,
      ifMatch: seededEvent.etag,
      isRecurring: false,
      patch: { location: 'Room 9' },
      hasExternalAttendees: true,
      notifyAttendees: true,
      sendInvitationsFrom: identity.id,
      sendInvitationsTo: ['bob@external.example'],
    });

    // 2. Durable-before-cache crash safety proof on a separate private event create.
    let durableCommittedId: string | null = null;
    await assert.rejects(
      () =>
        enqueueCalendarEventCreate(engine, stagingStore, {
          localEventId: 'local_evt_crash_proof',
          event: {
            calendar_id: cal.id,
            summary: 'Crash-safe solo focus block',
            start: '2027-08-02T09:00:00',
            end: '2027-08-02T10:00:00',
            timezone: 'UTC',
          },
          onAfterDurableCommit: (record) => {
            durableCommittedId = record.id;
            throw new Error('simulated crash after durable commit before cache update');
          },
        }),
      (err: unknown) => err instanceof CacheProjectionError,
    );
    assert.ok(durableCommittedId, 'Expected durable commit to complete before crash seam threw');
    assert.ok(
      await storage.durable.getPendingChangeById(durableCommittedId),
      'Durable row must survive cache-projection crash',
    );

    // Reconnect in background: solo event drains cleanly, guest edit stays strictly in waiting_user!
    await engine.start();
    const bgSnap = await engine.flush();
    assert.equal(bgSnap.counts.total, 1);
    assert.equal(bgSnap.counts.waitingUser, 1);
    assert.equal(bgSnap.items[0]?.id, guestEdit.id);
    assert.equal(
      bgSnap.items[0]?.lastErrorCode,
      CALENDAR_QUEUE_ERROR_CODES.ATTENDEE_NOTIFY_REQUIRES_FOREGROUND_CONFIRMATION,
    );
    assert.equal(
      (await fakeMail.smtpMessages()).length,
      0,
      'Background reconnect must NEVER email attendees',
    );

    // Verify the crash-safe solo event drained onto the real server!
    const crashSafeServerId = await stagingStore.resolveServerId(
      'calendar_event',
      'local_evt_crash_proof',
    );
    assert.ok(crashSafeServerId, 'Crash-safe event create must drain cleanly on reconnect');
    const crashSafeDoc = requireData(
      await session.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: { path: { id: crashSafeServerId } },
      }),
    );
    assert.equal(crashSafeDoc.summary, 'Crash-safe solo focus block');

    // Refuses confirmation while still in background.
    await assert.rejects(
      () => confirmForegroundAttendeeNotification(engine, guestEdit.id, () => appState),
      /foreground/i,
    );

    // Moving to foreground without explicit user confirmation STILL holds!
    appState = 'foreground';
    await engine.flush();
    assert.equal((await fakeMail.smtpMessages()).length, 0);

    // Explicit foreground confirmation saves the edit and emails bob@external.example once!
    await confirmForegroundAttendeeNotification(engine, guestEdit.id, () => appState);
    const doneSnap = await engine.flush();
    assert.equal(doneSnap.counts.total, 0);

    const updatedEvent = requireData(
      await session.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: { path: { id: seededEvent.id } },
      }),
    );
    assert.equal(updatedEvent.location, 'Room 9');

    const sent = await waitForSmtpCountSettled(server, session, 1, t.signal);
    assert.equal(sent.length, 1);
    assert.deepEqual([...sent[0]!.to], ['bob@external.example']);
    assert.match(sent[0]!.data, /METHOD:REQUEST/);
    assert.match(sent[0]!.data, /LOCATION:Room 9/);
  });

  it('replays offline Calendar and Mail declines with notify/comment across 412 + dropped-response retries, queues Delete-prompt declines as EVENT_RESPOND, replays pre-upgrade declines cleanly, and proves two-edge compatibility against the real Go server (#1434)', async (t) => {
    const server = await startTestOutpostServer({ fakeMail: true, signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const fakeMail = server.fakeMail!;
    const session = await server.bootstrapMobileSession({
      email: 'cal-rsvp-v2@example.test',
      username: 'calrsvpv2',
    });

    // Verify the live Go server advertises calendar_rsvp_v2 and calendar_location_suggestions.
    const meCaps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    const serverCapabilities = meCaps.capabilities ?? [];
    assert.equal(supportsCalendarRsvpV2(serverCapabilities), true);
    assert.equal(supportsCalendarLocationSuggestions(serverCapabilities), true);

    const account = await connectFakeMailAccount(session, fakeMail);
    const cal = requireData(
      await session.apiClient.POST('/api/v1/calendars', {
        body: { name: 'Invites V2', color: '#059669' },
      }),
    );

    // Deliver five single-event invitations in one sync batch.
    const inviteSpecs = [
      { key: 'quiet', subject: 'Quiet Decline Sync', uid: 'uid-rsvp-v2-quiet@partner.example' },
      { key: 'legacy', subject: 'Legacy Plain Delete', uid: 'uid-rsvp-v2-legacy@partner.example' },
      {
        key: 'mailQuiet',
        subject: 'Mail Quiet Decline',
        uid: 'uid-rsvp-v2-mail-quiet@partner.example',
      },
      { key: 'note', subject: 'Note Decline Sync', uid: 'uid-rsvp-v2-note@partner.example' },
      { key: 'preUpgrade', subject: 'Pre-Upgrade Decline', uid: 'uid-rsvp-v2-pre@partner.example' },
    ] as const;

    for (const spec of inviteSpecs) {
      await fakeMail.deliverMessage({
        subject: spec.subject,
        body: '',
        raw: buildSingleEventInviteRawEmail({
          from: 'organizer@partner.example',
          to: fakeMail.username,
          subject: spec.subject,
          messageId: `${spec.key}-1434@partner.example`,
          uid: spec.uid,
        }),
      });
    }

    const inboxMessages = await syncAccountAndWaitFor<
      components['schemas']['MailMessageSummary'][]
    >(
      server,
      session,
      account.id,
      async () => {
        const folders = await session.apiClient.GET('/api/v1/mail/folders', {
          params: { query: { account_id: account.id } },
        });
        const inbox = folders.data?.items?.find((f) => f.role === 'inbox');
        if (!inbox) {
          return null;
        }
        const res = await session.apiClient.GET('/api/v1/mail/messages', {
          params: { query: { folder_id: inbox.id } },
        });
        const items = res.data?.items ?? [];
        return inviteSpecs.every((s) => items.some((m) => m.subject === s.subject)) ? items : null;
      },
      t.signal,
    );

    const msgBySubject = new Map(inboxMessages.map((m) => [m.subject, m]));

    // Save the 4 Calendar-side invites onto the local Calendar via initial tentative response
    // (producing 4 initial SMTP replies; mailQuiet stays untouched in Inbox for Mail decline test).
    const saveToCalendar = async (subject: string) => {
      const msg = msgBySubject.get(subject);
      assert.ok(msg, `Missing inbox message for ${subject}`);
      const res = requireData(
        await session.apiClient.POST('/api/v1/mail/messages/{id}/invitation/response', {
          params: { path: { id: msg.id } },
          body: { status: 'tentative', calendar_id: cal.id },
        }),
      );
      const eventId = res.invitation?.saved?.event_id;
      assert.ok(eventId, `Expected saved event_id for ${subject}`);
      const doc = requireData(
        await session.apiClient.GET('/api/v1/calendar/events/{id}', {
          params: { path: { id: eventId } },
        }),
      );
      return { eventId, etag: doc.etag, messageId: msg.id };
    };

    const quietEvt = await saveToCalendar('Quiet Decline Sync');
    const legacyEvt = await saveToCalendar('Legacy Plain Delete');
    const noteEvt = await saveToCalendar('Note Decline Sync');
    const preEvt = await saveToCalendar('Pre-Upgrade Decline');
    const mailQuietMsg = msgBySubject.get('Mail Quiet Decline')!;

    const smtpBaseline = await waitForSmtpCountSettled(server, session, 4, t.signal);
    assert.equal(smtpBaseline.length, 4);

    // Bump ETags on quietEvt and noteEvt on "another device" so mobile replays hit 412 first.
    await session.apiClient.PATCH('/api/v1/calendar/events/{id}', {
      params: { path: { id: quietEvt.eventId }, header: { 'If-Match': quietEvt.etag } },
      body: { description: 'Remote update before quiet decline replay' },
    });
    await session.apiClient.PATCH('/api/v1/calendar/events/{id}', {
      params: { path: { id: noteEvt.eventId }, header: { 'If-Match': noteEvt.etag } },
      body: { description: 'Remote update before note decline replay' },
    });

    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const calStagingStore = createDurableWave2StagingStore({ durableStore: storage.durable });
    const mailStagingStore = createDurableMailStagingStore({
      durableStore: storage.durable,
      binaryFiles: createNodeBinaryFileStore(),
      pendingUploadsDir: storage.layout.pendingUploadsDir,
      durableFilesDir: storage.layout.durableFilesDir,
      automaticCacheDir: storage.layout.automaticCacheDir,
    });

    // Start connected as if talking to an older server lacking calendar_rsvp_v2 (Edge 2 check).
    let activeCapabilities: readonly string[] = [
      MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY,
      MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY,
    ];

    const registry = createPendingChangesRegistry();
    registerCalendarReplayRules(registry, {
      stagingStore: calStagingStore,
      getCapabilities: () => activeCapabilities,
    });
    registerMailReplayRules(registry, {
      durableStore: storage.durable,
      stagingStore: mailStagingStore,
      getCapabilities: () => activeCapabilities,
    });

    const wireTrace: {
      readonly method: string;
      readonly path: string;
      readonly idempotencyKey: string | null;
      readonly body: unknown;
      readonly status: number;
    }[] = [];
    const droppedOnce = new Set<string>();

    const tracingFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      let parsedBody: unknown = undefined;
      if (typeof init?.body === 'string' && init.body.length > 0) {
        try {
          parsedBody = JSON.parse(init.body);
        } catch {
          parsedBody = init.body;
        }
      }
      const resp = await fetch(input, init);
      wireTrace.push({
        method,
        path: url.pathname,
        idempotencyKey: headers.get('Idempotency-Key'),
        body: parsedBody,
        status: resp.status,
      });
      // Simulate mid-flight response drops AFTER server persisted decline on noteEvt & preEvt!
      if (
        method === 'POST' &&
        resp.status === 200 &&
        (url.pathname === `/api/v1/calendar/events/${noteEvt.eventId}/response` ||
          url.pathname === `/api/v1/calendar/events/${preEvt.eventId}/response`) &&
        !droppedOnce.has(url.pathname)
      ) {
        droppedOnce.add(url.pathname);
        throw new Error(`simulated drop after 200 on ${url.pathname}`);
      }
      return resp;
    };

    const clock = createManualClock();
    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session, serverCapabilities),
      fetchImpl: tracingFetch,
      clock: clock.clock,
    });
    t.after(() => engine.stop());

    // Edge 2: On an older server lacking calendar_rsvp_v2, queueing notify: false with capabilities
    // throws CalendarRsvpV2CapabilityRequiredError, and an already-queued notify: false holds in waiting_user.
    await assert.rejects(
      () =>
        enqueueCalendarEventDelete(engine, calStagingStore, {
          serverEventId: quietEvt.eventId,
          ifMatch: quietEvt.etag,
          isRecurring: false,
          decline: { notify: false },
          capabilities: activeCapabilities,
        }),
      (err: unknown) => err instanceof CalendarRsvpV2CapabilityRequiredError,
    );

    const quietRecord = await enqueueCalendarEventDelete(engine, calStagingStore, {
      serverEventId: quietEvt.eventId,
      ifMatch: quietEvt.etag,
      isRecurring: false,
      decline: { notify: false },
    });
    assert.ok(quietRecord);
    assert.equal(quietRecord.action, CALENDAR_PENDING_ACTIONS.EVENT_RESPOND);

    await engine.start();
    const gatedSnap = await engine.flush();
    assert.equal(gatedSnap.counts.waitingUser, 1);
    assert.equal(
      gatedSnap.items[0]?.lastErrorCode,
      CALENDAR_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_RSVP_V2,
    );
    assert.equal(
      wireTrace.length,
      0,
      'Must not send quiet decline to an older server lacking calendar_rsvp_v2',
    );

    // Now switch to full server capabilities (including calendar_rsvp_v2) and queue the remaining items.
    activeCapabilities = serverCapabilities;
    await engine.retryItem(quietRecord.id);

    // Edge 1: Older app plain DELETE (no decline options) against the new server.
    const legacyDeleteRecord = await enqueueCalendarEventDelete(engine, calStagingStore, {
      serverEventId: legacyEvt.eventId,
      ifMatch: legacyEvt.etag,
      isRecurring: false,
    });
    assert.ok(legacyDeleteRecord);
    assert.equal(legacyDeleteRecord.action, CALENDAR_PENDING_ACTIONS.EVENT_DELETE);

    // Mail offline quiet decline (notify: false).
    await enqueueSingleEventInvitationReply(engine, {
      messageId: mailQuietMsg.id,
      status: 'declined',
      calendarId: cal.id,
      notify: false,
    });

    // Delete-prompt decline with note (queues as EVENT_RESPOND, hits 412 + dropped response).
    const noteRecord = await enqueueCalendarEventDelete(engine, calStagingStore, {
      serverEventId: noteEvt.eventId,
      ifMatch: noteEvt.etag,
      isRecurring: false,
      decline: { notify: true, comment: 'Flight conflict' },
      capabilities: activeCapabilities,
    });
    assert.ok(noteRecord);
    assert.equal(noteRecord.action, CALENDAR_PENDING_ACTIONS.EVENT_RESPOND);

    // Pre-upgrade queued decline (without notify/comment fields, hits dropped response).
    const preRecord = await engine.enqueue<CalendarEventRespondPayload>({
      itemKey: `calendar_event:${preEvt.eventId}`,
      entityType: 'calendar_event',
      entityId: preEvt.eventId,
      action: CALENDAR_PENDING_ACTIONS.EVENT_RESPOND,
      ifMatch: preEvt.etag,
      payload: {
        serverEventId: preEvt.eventId,
        status: 'declined',
        isRecurring: false,
      },
      displayLabel: 'RSVP declined',
    });

    // First flush drains quiet, legacy plain DELETE, mailQuiet; note & pre drop after 200.
    const afterFirstFlush = await engine.flush();
    assert.equal(afterFirstFlush.counts.waitingRetry, 2);

    // Second flush retries note & pre with the EXACT SAME Idempotency-Key (server idempotency replay).
    const finalSnap = await engine.flush({ ignoreBackoff: true });
    assert.equal(finalSnap.counts.total, 0);

    // Verify wire traces:
    // - quietEvt: 412 -> GET -> 200 with SAME Idempotency-Key and { status: 'declined', notify: false }.
    const quietPosts = wireTrace.filter(
      (r) =>
        r.method === 'POST' && r.path === `/api/v1/calendar/events/${quietEvt.eventId}/response`,
    );
    assert.deepEqual(
      quietPosts.map((r) => ({ status: r.status, key: r.idempotencyKey, body: r.body })),
      [
        {
          status: 412,
          key: quietRecord.idempotencyKey,
          body: { status: 'declined', notify: false },
        },
        {
          status: 200,
          key: quietRecord.idempotencyKey,
          body: { status: 'declined', notify: false },
        },
      ],
    );

    // - noteEvt: 412 -> GET -> 200 (dropped) -> 200 (replay) with SAME Idempotency-Key and comment preserved (omitting redundant notify: true).
    const notePosts = wireTrace.filter(
      (r) =>
        r.method === 'POST' && r.path === `/api/v1/calendar/events/${noteEvt.eventId}/response`,
    );
    assert.deepEqual(
      notePosts.map((r) => ({ status: r.status, key: r.idempotencyKey, body: r.body })),
      [
        {
          status: 412,
          key: noteRecord.idempotencyKey,
          body: { status: 'declined', comment: 'Flight conflict' },
        },
        {
          status: 200,
          key: noteRecord.idempotencyKey,
          body: { status: 'declined', comment: 'Flight conflict' },
        },
        {
          status: 200,
          key: noteRecord.idempotencyKey,
          body: { status: 'declined', comment: 'Flight conflict' },
        },
      ],
    );

    // - preEvt: strictly { status: 'declined' } (no notify/comment keys) across initial + idempotent replay.
    const prePosts = wireTrace.filter(
      (r) => r.method === 'POST' && r.path === `/api/v1/calendar/events/${preEvt.eventId}/response`,
    );
    assert.deepEqual(
      prePosts.map((r) => ({ status: r.status, key: r.idempotencyKey, body: r.body })),
      [
        { status: 200, key: preRecord.idempotencyKey, body: { status: 'declined' } },
        { status: 200, key: preRecord.idempotencyKey, body: { status: 'declined' } },
      ],
    );

    // - legacyEvt: plain DELETE with no body succeeded with 204!
    const legacyDeletes = wireTrace.filter(
      (r) => r.method === 'DELETE' && r.path === `/api/v1/calendar/events/${legacyEvt.eventId}`,
    );
    assert.equal(legacyDeletes.length, 1);
    assert.equal(legacyDeletes[0]!.status, 204);
    assert.equal(legacyDeletes[0]!.body, undefined);

    // Verify all 5 invites are now in Calendar Trash (none left live on Calendar).
    const trashRes = requireData(await session.apiClient.GET('/api/v1/calendar/trash'));
    const trashedSummaries = new Set((trashRes.items ?? []).map((item) => item.summary));
    for (const spec of inviteSpecs) {
      assert.equal(
        trashedSummaries.has(spec.subject),
        true,
        `Expected "${spec.subject}" to be in Calendar Trash`,
      );
    }

    // Sentinel ordering SMTP verification (zero sleeps!):
    // Expected total SMTP = 4 initial tentatives + 1 note decline + 1 pre-upgrade decline = 6.
    // Quiet decline, older-app plain DELETE, and Mail quiet decline MUST have sent ZERO emails,
    // and 412 + dropped-response retries MUST have sent ZERO duplicate emails!
    const smtpFinal = await waitForSmtpCountSettled(server, session, 6, t.signal);
    assert.equal(
      smtpFinal.length,
      6,
      'Expected exactly 2 decline emails (note + pre-upgrade) and zero emails for quiet declines / legacy plain DELETE',
    );
    const declineEmails = smtpFinal.slice(4);
    const noteEmail = declineEmails.find((m) => m.data.includes('Note Decline Sync'));
    const preEmail = declineEmails.find((m) => m.data.includes('Pre-Upgrade Decline'));
    assert.ok(noteEmail, 'Expected organizer decline email for Note Decline Sync');
    assert.ok(preEmail, 'Expected organizer decline email for Pre-Upgrade Decline');
    assert.match(noteEmail.data, /PARTSTAT=(?:3D)?DECLINED/);
    assert.match(noteEmail.data, /Flight conflict/);
    assert.match(preEmail.data, /PARTSTAT=(?:3D)?DECLINED/);
  });
});
