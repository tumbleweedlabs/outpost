import { createOutpostClient } from '@outpost/api-client';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { MOBILE_CAPABILITIES } from '../auth/capabilities';
import { sha256Hex } from '../core/sha256';
import {
  createDiskFullGuard,
  createDurableDriveStagingStore,
  openCacheDatabase,
  openDurableDatabase,
} from '../storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../storage/node-sqlite-adapter';
import { createStoreCoreBundle } from '../stores/core';
import {
  DRIVE_CACHED_TREE_META_KEY,
  createDriveReadThroughStore,
  driveCachedFolderListedKey,
  upsertDriveBulkItemsTx,
  upsertDriveSearchItemsTx,
  writeCachedDriveViewSnapshotTx,
  type DriveReadThroughStore,
} from '../stores/drive';
import {
  DRIVE_PENDING_ACTIONS,
  DRIVE_QUEUE_ERROR_CODES,
  DriveCapabilityRequiredError,
  DriveTrashShareWarningRequiredError,
  OnlineOnlyDriveActionError,
  assertDriveActionQueueable,
  confirmDriveTrashRevokesShares,
  discoverCausalDriveDependencies,
  enqueueDriveFileCreate,
  enqueueDriveFileEdit,
  enqueueDriveFolderCreate,
  enqueueDriveItemMove,
  enqueueDriveItemRename,
  enqueueDriveItemTrash,
  formatDriveAttributionLabel,
  formatDriveConflictCopyName,
  isHeldDriveTrashShareItem,
  registerDriveReplayRules,
  resolveDriveConflictKeepBoth,
  resolveDriveConflictKeepMine,
  resolveDriveConflictKeepServer,
} from './drive-replay-rules';
import { createPendingChangesEngine } from './engine';
import { createPendingChangesRegistry } from './registry';

function json(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...(extraHeaders ?? {}) },
  });
}

interface RecordedReq {
  readonly method: string;
  readonly pathname: string;
  readonly searchParams: URLSearchParams;
  readonly headers: Headers;
  readonly body: unknown;
  readonly rawBody: Uint8Array;
}

async function createDriveQueueHarness(options?: {
  readonly capabilities?: readonly string[];
  readonly maxSimpleUploadBytes?: number;
  readonly tusChunkBytes?: number;
  readonly wrapDriveStore?: (base: DriveReadThroughStore) => DriveReadThroughStore;
}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'outpost-drive-queue-'));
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
  const driveStagingStore = createDurableDriveStagingStore({ durableStore });

  let capabilities: readonly string[] | undefined = options?.capabilities;

  const requests: RecordedReq[] = [];
  let handler: (req: RecordedReq) => Response | Promise<Response> = () =>
    new Response(null, { status: 404 });

  const fetchImpl: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    let rawBuf = new Uint8Array(0);
    if (method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') {
      if (init?.body instanceof Uint8Array) {
        rawBuf = new Uint8Array(init.body);
      } else if (typeof init?.body === 'string') {
        rawBuf = new TextEncoder().encode(init.body);
      } else if (typeof request.arrayBuffer === 'function') {
        rawBuf = new Uint8Array(await request.arrayBuffer());
      } else {
        rawBuf = new TextEncoder().encode(await request.text());
      }
    }
    let parsedBody: unknown;
    const contentType = request.headers.get('content-type') ?? '';
    if (rawBuf.byteLength > 0 && contentType.includes('json')) {
      parsedBody = JSON.parse(new TextDecoder().decode(rawBuf)) as unknown;
    }
    const recorded: RecordedReq = {
      method,
      pathname: url.pathname,
      searchParams: url.searchParams,
      headers: request.headers,
      body: parsedBody,
      rawBody: rawBuf,
    };
    requests.push(recorded);
    eventTimeline.push(`http:${method}:${url.pathname}`);
    return handler(recorded);
  };

  const teardownCallbacks: (() => void | Promise<void>)[] = [];
  const storeCore = createStoreCoreBundle({
    storage: { cache: cacheStore, durable: durableStore },
    createDiskFullGuard: (guardOptions) => createDiskFullGuard(guardOptions),
    registerSessionTeardown: (fn) => {
      teardownCallbacks.push(fn);
      return () => {
        const idx = teardownCallbacks.indexOf(fn);
        if (idx >= 0) teardownCallbacks.splice(idx, 1);
      };
    },
  });
  const apiClient = createOutpostClient({
    baseUrl: 'https://outpost.example.test',
    fetch: fetchImpl,
  });
  const rawDriveStore = createDriveReadThroughStore({
    core: storeCore,
    apiClient,
    backgroundApiClient: apiClient,
    getCapabilities: () => capabilities ?? [MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS],
  });
  const readParentMapCalls: number[] = [];
  const readParentIdCalls: string[] = [];
  const eventTimeline: string[] = [];
  const baseDriveStore: DriveReadThroughStore = {
    ...rawDriveStore,
    captureFenceToken: () => {
      eventTimeline.push('captureFenceToken');
      return rawDriveStore.captureFenceToken();
    },
    captureGeneration: () => {
      eventTimeline.push('captureGeneration');
      return rawDriveStore.captureGeneration();
    },
    readParentMap: async () => {
      readParentMapCalls.push(Date.now());
      return rawDriveStore.readParentMap();
    },
    readParentId: async (itemId: string) => {
      readParentIdCalls.push(itemId);
      return rawDriveStore.readParentId(itemId);
    },
  };
  const driveStore = options?.wrapDriveStore
    ? options.wrapDriveStore(baseDriveStore)
    : baseDriveStore;

  const registry = createPendingChangesRegistry();
  registerDriveReplayRules(registry, {
    durableStore,
    cacheStore,
    driveStore,
    driveStagingStore,
    binaryFiles,
    filesystem,
    pendingUploadsDir,
    maxSimpleUploadBytes: options?.maxSimpleUploadBytes,
    tusChunkBytes: options?.tusChunkBytes,
    getLocalDeviceName: () => 'Pixel 9',
    ...(capabilities !== undefined ? { getCapabilities: () => capabilities } : {}),
  });

  let now = Date.parse('2026-12-23T10:00:00.000Z');
  const engine = createPendingChangesEngine({
    instanceUrl: 'https://outpost.example.test',
    durableStore,
    cacheStore,
    registry,
    authSession: {
      state: {
        status: 'signed_in',
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_drive_test',
        userId: 'usr_1',
        protocolStatus: 'compatible',
        capabilities: capabilities ?? [MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS],
      },
      getAccessToken: async () => 'token-drive',
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'token-drive-2',
        accessExpiresAt: '2026-12-23T11:00:00.000Z',
      }),
      signOut: async () => undefined,
    },
    clock: {
      now: () => now,
      nowIso: () => new Date(now).toISOString(),
      setTimeout: () => ({ id: 1 }) as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: () => undefined,
    },
    fetchImpl,
  });

  await engine.start();

  return {
    engine,
    registry,
    durableStore,
    cacheStore,
    storeCore,
    driveStore,
    eventTimeline,
    readParentMapCalls,
    readParentIdCalls,
    driveStagingStore,
    binaryFiles,
    filesystem,
    pendingUploadsDir,
    requests,
    setCapabilities(next: readonly string[]) {
      capabilities = next;
    },
    advanceClock(ms: number) {
      now += ms;
    },
    setFetchHandler(next: (req: RecordedReq) => Response | Promise<Response>) {
      handler = next;
    },
    async cleanup() {
      await engine.stop();
      for (const fn of [...teardownCallbacks]) {
        await fn();
      }
      await cacheStore.close();
      await durableStore.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('Drive unified offline replay rules (#1287)', () => {
  it('enqueues drive.item.trash and cancels cleanly by ID before dispatch with zero network calls', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const record = await enqueueDriveItemTrash(harness.engine, {
        itemId: 'itm_report',
        name: 'Report.pdf',
        kind: 'file',
      });
      expect(record.action).toBe(DRIVE_PENDING_ACTIONS.ITEM_TRASH);
      expect(record.entityType).toBe('drive');
      expect(record.entityId).toBe('itm_report');

      const cancelled = await harness.engine.cancelItem(record.id);
      expect(cancelled).toMatchObject({ id: record.id, status: 'cancelled' });

      const after = await harness.engine.flush();
      expect(after.counts.total).toBe(0);
      expect(harness.requests).toHaveLength(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('rejects permanent delete actions as online-only and enforces active Share Link confirmation on offline Trash', async () => {
    expect(() => assertDriveActionQueueable('drive.trash.delete_forever')).toThrow(
      OnlineOnlyDriveActionError,
    );
    expect(() => assertDriveActionQueueable('drive.trash.empty')).toThrow(
      OnlineOnlyDriveActionError,
    );

    const harness = await createDriveQueueHarness();
    try {
      await expect(
        enqueueDriveItemTrash(harness.engine, {
          itemId: 'itm_shared',
          name: 'Deck.pdf',
          kind: 'file',
          knownActiveShareCount: 2,
        }),
      ).rejects.toThrow(DriveTrashShareWarningRequiredError);
    } finally {
      await harness.cleanup();
    }
  });

  it('replays impact check + POST /api/v1/drive/trash with expected_write_etag and Idempotency-Key and handles 404 quietly', async () => {
    const harness = await createDriveQueueHarness();
    try {
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/trash/impact' && req.method === 'POST') {
          return json({ active_share_count: 0, affected_item_count: 0 });
        }
        if (req.pathname === '/api/v1/drive/trash' && req.method === 'POST') {
          return new Response(null, { status: 204 });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const rec = await enqueueDriveItemTrash(harness.engine, {
        itemId: 'itm_report',
        name: 'Report.pdf',
        kind: 'file',
        expectedWriteEtag: '"w-trash-1"',
      });
      const snapshot = await harness.engine.flush();
      expect(snapshot.counts.total).toBe(0);
      expect(harness.requests.map((r) => [r.method, r.pathname, r.body])).toEqual([
        ['POST', '/api/v1/drive/trash/impact', { item_ids: ['itm_report'] }],
        [
          'POST',
          '/api/v1/drive/trash',
          { item_ids: ['itm_report'], expected_write_etag: { itm_report: '"w-trash-1"' } },
        ],
      ]);
      expect(harness.requests[1]!.headers.get('idempotency-key')).toBe(rec.idempotencyKey);

      // 404 on impact completes quietly without error.
      harness.setFetchHandler(() => json({ title: 'Not found' }, 404));
      await enqueueDriveItemTrash(harness.engine, {
        itemId: 'itm_gone',
        name: 'Gone.pdf',
        kind: 'file',
      });
      expect((await harness.engine.flush()).counts.total).toBe(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('holds delete in waiting_user if new Share Links appeared before reconnect, then completes after confirm', async () => {
    const harness = await createDriveQueueHarness();
    try {
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/trash/impact' && req.method === 'POST') {
          return json({ active_share_count: 2, affected_item_count: 1 });
        }
        if (req.pathname === '/api/v1/drive/trash' && req.method === 'POST') {
          return new Response(null, { status: 204 });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const record = await enqueueDriveItemTrash(harness.engine, {
        itemId: 'itm_report',
        name: 'Report.pdf',
        kind: 'file',
      });
      const heldSnapshot = await harness.engine.flush();
      expect(heldSnapshot.counts.waitingUser).toBe(1);
      const held = heldSnapshot.items[0]!;
      expect(held.id).toBe(record.id);
      expect(held.lastErrorCode).toBe(DRIVE_QUEUE_ERROR_CODES.DELETE_ACTIVE_SHARE_HOLD);
      expect(isHeldDriveTrashShareItem(held)).toBe(true);
      expect(harness.requests.some((r) => r.pathname === '/api/v1/drive/trash')).toBe(false);

      await confirmDriveTrashRevokesShares(harness.engine, held.id);
      const done = await harness.engine.flush();
      expect(done.counts.total).toBe(0);
      expect(harness.requests.some((r) => r.pathname === '/api/v1/drive/trash')).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it('replays causal folder -> subfolder -> file create -> edit -> rename -> move -> trash in order with server ID substitution and write_etag chaining', async () => {
    const harness = await createDriveQueueHarness();
    try {
      // Stop draining while building the full offline chain so every mutation queues first.
      await harness.engine.stop();

      const folderA = await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        { name: 'Projects' },
        harness.driveStagingStore,
      );
      const folderB = await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        { name: 'Q4', parentId: folderA.localFolderId },
        harness.driveStagingStore,
      );
      const folderDest = await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        { name: 'Archive' },
        harness.driveStagingStore,
      );
      const createdFile = await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'plan.md',
          parentId: folderB.localFolderId,
          textContent: 'v1 content',
          mimeType: 'text/markdown',
        },
        harness.driveStagingStore,
      );
      await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: createdFile.localItemId,
          name: 'plan.md',
          parentId: folderB.localFolderId,
          textContent: 'v2 edited offline',
          mimeType: 'text/markdown',
        },
        harness.driveStagingStore,
      );
      await enqueueDriveItemRename(
        harness.engine,
        {
          itemId: createdFile.localItemId,
          kind: 'file',
          name: 'plan-final.md',
          previousName: 'plan.md',
          parentId: folderB.localFolderId,
        },
        harness.durableStore,
      );
      await enqueueDriveItemMove(harness.engine, harness.durableStore, {
        itemId: createdFile.localItemId,
        kind: 'file',
        name: 'plan-final.md',
        sourceParentId: folderB.localFolderId,
        destinationId: folderDest.localFolderId,
      });
      await enqueueDriveItemTrash(harness.engine, {
        itemId: createdFile.localItemId,
        name: 'plan-final.md',
        kind: 'file',
      });

      const order: string[] = [];
      let currentFileEtag = '"w1"';
      let currentFileName = 'plan.md';
      let currentFileParent = 'fld_q4';

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/folders' && req.method === 'POST') {
          const body = req.body as { name: string; parent_id?: string };
          order.push(`folder:${body.name}@${body.parent_id ?? 'root'}`);
          if (body.name === 'Projects') {
            return json(
              { id: 'fld_projects', kind: 'folder', name: 'Projects', path: 'Projects' },
              201,
            );
          }
          if (body.name === 'Q4') {
            expect(body.parent_id).toBe('fld_projects');
            return json(
              {
                id: 'fld_q4',
                kind: 'folder',
                name: 'Q4',
                parent_id: 'fld_projects',
                path: 'Projects/Q4',
              },
              201,
            );
          }
          if (body.name === 'Archive') {
            return json(
              { id: 'fld_archive', kind: 'folder', name: 'Archive', path: 'Archive' },
              201,
            );
          }
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          const name = req.searchParams.get('name');
          const parentId = req.searchParams.get('parent_id');
          const collision = req.searchParams.get('collision');
          const ifMatch = req.headers.get('if-match');
          if (!collision) {
            expect(parentId).toBe('fld_q4');
            expect(name).toBe('plan.md');
            order.push(`create:${name}@${parentId}`);
            currentFileEtag = '"w1"';
            return json(
              {
                id: 'itm_plan',
                kind: 'file',
                name: 'plan.md',
                parent_id: 'fld_q4',
                path: 'Projects/Q4/plan.md',
                write_etag: '"w1"',
                content_sha256: sha256Hex('v1 content'),
              },
              201,
            );
          }
          if (collision === 'replace') {
            expect(ifMatch).toBe('"w1"');
            order.push(`edit:${name}@${parentId}:ifMatch=${ifMatch}`);
            currentFileEtag = '"w2"';
            return json(
              {
                id: 'itm_plan',
                kind: 'file',
                name: 'plan.md',
                parent_id: 'fld_q4',
                path: 'Projects/Q4/plan.md',
                write_etag: '"w2"',
                content_sha256: sha256Hex('v2 edited offline'),
              },
              200,
            );
          }
        }
        if (req.pathname === '/api/v1/drive/items/itm_plan' && req.method === 'GET') {
          return json({
            id: 'itm_plan',
            kind: 'file',
            name: currentFileName,
            parent_id: currentFileParent,
            write_etag: currentFileEtag,
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_plan' && req.method === 'PATCH') {
          const ifMatch = req.headers.get('if-match');
          expect(ifMatch).toBe('"w2"');
          const body = req.body as { name: string };
          currentFileName = body.name;
          currentFileEtag = '"w3"';
          order.push(`rename:${body.name}:ifMatch=${ifMatch}`);
          return json({
            id: 'itm_plan',
            kind: 'file',
            name: body.name,
            parent_id: currentFileParent,
            write_etag: '"w3"',
          });
        }
        if (req.pathname === '/api/v1/drive/items/transfer' && req.method === 'POST') {
          const body = req.body as {
            operation: string;
            item_ids: string[];
            destination_id?: string;
            expected_write_etag?: Record<string, string>;
          };
          expect(body.operation).toBe('move');
          expect(body.item_ids).toEqual(['itm_plan']);
          expect(body.destination_id).toBe('fld_archive');
          expect(body.expected_write_etag).toEqual({ itm_plan: '"w3"' });
          currentFileParent = 'fld_archive';
          currentFileEtag = '"w4"';
          order.push(`move:itm_plan->${body.destination_id}:etag="w3"`);
          return json({
            items: [
              {
                id: 'itm_plan',
                kind: 'file',
                name: currentFileName,
                parent_id: 'fld_archive',
                write_etag: '"w4"',
              },
            ],
          });
        }
        if (req.pathname === '/api/v1/drive/trash/impact' && req.method === 'POST') {
          return json({ active_share_count: 0, affected_item_count: 0 });
        }
        if (req.pathname === '/api/v1/drive/trash' && req.method === 'POST') {
          const body = req.body as {
            item_ids: string[];
            expected_write_etag?: Record<string, string>;
          };
          expect(body.item_ids).toEqual(['itm_plan']);
          expect(body.expected_write_etag).toEqual({ itm_plan: '"w4"' });
          order.push('trash:itm_plan:etag="w4"');
          return new Response(null, { status: 204 });
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      await harness.engine.start();
      const settled = await harness.engine.flush();
      expect(settled.counts.total).toBe(0);

      // Causal ordering assertions: Projects -> Q4 -> create plan.md -> edit -> rename -> move -> trash.
      expect(order.indexOf('folder:Projects@root')).toBeLessThan(
        order.indexOf('folder:Q4@fld_projects'),
      );
      expect(order.indexOf('folder:Q4@fld_projects')).toBeLessThan(
        order.indexOf('create:plan.md@fld_q4'),
      );
      expect(order.indexOf('create:plan.md@fld_q4')).toBeLessThan(
        order.indexOf('edit:plan.md@fld_q4:ifMatch="w1"'),
      );
      expect(order.indexOf('edit:plan.md@fld_q4:ifMatch="w1"')).toBeLessThan(
        order.indexOf('rename:plan-final.md:ifMatch="w2"'),
      );
      expect(order.indexOf('folder:Archive@root')).toBeLessThan(
        order.indexOf('move:itm_plan->fld_archive:etag="w3"'),
      );
      expect(order.indexOf('rename:plan-final.md:ifMatch="w2"')).toBeLessThan(
        order.indexOf('move:itm_plan->fld_archive:etag="w3"'),
      );
      expect(order.indexOf('move:itm_plan->fld_archive:etag="w3"')).toBeLessThan(
        order.indexOf('trash:itm_plan:etag="w4"'),
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('waits on S3 202 move job completion and chains the refreshed write_etag into the dependent rename', async () => {
    const harness = await createDriveQueueHarness();
    try {
      await harness.engine.stop();

      await enqueueDriveItemMove(harness.engine, harness.durableStore, {
        itemId: 'itm_s3',
        kind: 'file',
        name: 'deck.pptx',
        destinationId: 'fld_dest',
        expectedWriteEtag: '"w-s3-1"',
      });
      await enqueueDriveItemRename(harness.engine, {
        itemId: 'itm_s3',
        kind: 'file',
        name: 'deck-v2.pptx',
        previousName: 'deck.pptx',
        expectedWriteEtag: '"w-s3-1"',
      });

      let pollCount = 0;
      let renameIfMatchSeen: string | null = null;
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/transfer' && req.method === 'POST') {
          return json({ job_id: 'job_s3_move_1' }, 202);
        }
        if (req.pathname === '/api/v1/jobs/job_s3_move_1' && req.method === 'GET') {
          pollCount += 1;
          return json({
            id: 'job_s3_move_1',
            status: pollCount >= 2 ? 'succeeded' : 'running',
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_s3' && req.method === 'GET') {
          return json({
            id: 'itm_s3',
            kind: 'file',
            name: 'deck.pptx',
            parent_id: 'fld_dest',
            write_etag: '"w-s3-2"',
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_s3' && req.method === 'PATCH') {
          renameIfMatchSeen = req.headers.get('if-match');
          return json({
            id: 'itm_s3',
            kind: 'file',
            name: 'deck-v2.pptx',
            parent_id: 'fld_dest',
            write_etag: '"w-s3-3"',
          });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await harness.engine.start();
      const first = await harness.engine.flush();
      // Move job still running -> rename MUST NOT have fired yet.
      expect(first.counts.total).toBe(2);
      expect(renameIfMatchSeen).toBeNull();
      expect(
        harness.requests.filter((r) => r.pathname === '/api/v1/drive/items/transfer'),
      ).toHaveLength(1);

      harness.advanceClock(2_000);
      const second = await harness.engine.flush();
      expect(second.counts.total).toBe(0);
      expect(pollCount).toBe(2);
      expect(renameIfMatchSeen).toBe('"w-s3-2"');
      // Never double-POSTed /transfer.
      expect(
        harness.requests.filter((r) => r.pathname === '/api/v1/drive/items/transfer'),
      ).toHaveLength(1);
    } finally {
      await harness.cleanup();
    }
  });

  it('self-heals identical 412 edits via content_sha256 AND via remote byte comparison when content_sha256 is absent', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const sameText = 'Identical content from two devices';
      const sameSha = sha256Hex(sameText);

      // Case A: server returns content_sha256 matching local SHA-256 -> self-heals without downloading bytes!
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/itm_same_sha' && req.method === 'GET') {
          return json({
            id: 'itm_same_sha',
            kind: 'file',
            name: 'notes.md',
            write_etag: '"w-remote-2"',
            content_sha256: sameSha,
          });
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          return json({ code: 'version_conflict', detail: 'Changed remotely' }, 412);
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_same_sha',
          name: 'notes.md',
          textContent: sameText,
          baseWriteEtag: '"w-stale-1"',
        },
        harness.driveStagingStore,
      );
      const snapA = await harness.engine.flush();
      expect(snapA.counts.total).toBe(0);
      expect(await harness.driveStagingStore.listConflicts()).toHaveLength(0);
      expect(harness.requests.some((r) => r.pathname.endsWith('/download'))).toBe(false);
      expect((await harness.driveStagingStore.getLink('itm_same_sha'))?.writeEtag).toBe(
        '"w-remote-2"',
      );

      // Case B: server omits content_sha256 (e.g. S3 ETag-only) -> downloads remote bytes, hashes, self-heals!
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/itm_same_bytes' && req.method === 'GET') {
          return json({
            id: 'itm_same_bytes',
            kind: 'file',
            name: 's3doc.txt',
            write_etag: '"w-s3-etag"',
          });
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          return json({ code: 'version_conflict', detail: 'Changed remotely' }, 412);
        }
        if (
          req.pathname === '/api/v1/drive/items/itm_same_bytes/download' &&
          req.method === 'GET'
        ) {
          return new Response(sameText, { status: 200 });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_same_bytes',
          name: 's3doc.txt',
          textContent: sameText,
          baseWriteEtag: '"w-stale-s3"',
        },
        harness.driveStagingStore,
      );
      const snapB = await harness.engine.flush();
      expect(snapB.counts.total).toBe(0);
      expect(await harness.driveStagingStore.listConflicts()).toHaveLength(0);
      expect(
        harness.requests.some((r) => r.pathname === '/api/v1/drive/items/itm_same_bytes/download'),
      ).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it('stages genuine 412 conflicts with attribution without blocking independent subtrees, and resolves Keep mine / Keep server / Keep both', async () => {
    const harness = await createDriveQueueHarness();
    try {
      await harness.engine.stop();

      const conflictEdit = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_budget',
          name: 'budget.md',
          parentId: 'fld_fin',
          textContent: 'local mobile edits',
          mimeType: 'text/markdown',
          baseWriteEtag: '"w-old"',
          localModifiedAt: '2026-12-23T09:15:00.000Z',
          localDeviceName: 'Pixel 9',
        },
        harness.driveStagingStore,
      );
      // Independent folder + file must NOT be blocked by itm_budget's conflict!
      const independentFolder = await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        { name: 'Photos' },
        harness.driveStagingStore,
      );
      await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'trip.txt',
          parentId: independentFolder.localFolderId,
          textContent: 'independent subtree content',
        },
        harness.driveStagingStore,
      );

      let uploadCalls: {
        name: string | null;
        collision: string | null;
        ifMatch: string | null;
        text: string;
      }[] = [];
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/folders' && req.method === 'POST') {
          return json({ id: 'fld_photos', kind: 'folder', name: 'Photos' }, 201);
        }
        if (req.pathname === '/api/v1/drive/items/itm_budget' && req.method === 'GET') {
          return json({
            id: 'itm_budget',
            kind: 'file',
            name: 'budget.md',
            parent_id: 'fld_fin',
            path: 'Finance/budget.md',
            mime_type: 'text/markdown',
            size_bytes: 20,
            write_etag: '"w-server-9"',
            content_sha256: sha256Hex('desktop server edits'),
            modified_at: '2026-12-23T09:10:00.000Z',
            last_modified_device_name: 'MacBook Pro',
            last_modified_source: 'drive',
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_budget/download' && req.method === 'GET') {
          return new Response('desktop server edits', { status: 200 });
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          const name = req.searchParams.get('name');
          const collision = req.searchParams.get('collision');
          const ifMatch = req.headers.get('if-match');
          const text = new TextDecoder().decode(req.rawBody);
          uploadCalls.push({ name, collision, ifMatch, text });
          if (name === 'budget.md' && ifMatch === '"w-old"') {
            return json({ code: 'version_conflict', detail: 'File modified remotely' }, 412);
          }
          return json(
            {
              id: name === 'trip.txt' ? 'itm_trip' : 'itm_created_copy',
              kind: 'file',
              name,
              parent_id: req.searchParams.get('parent_id') ?? undefined,
              write_etag: '"w-next"',
            },
            201,
          );
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await harness.engine.start();
      const snap = await harness.engine.flush();

      // Independent Photos/trip.txt succeeded while only budget.md is conflicted!
      expect(snap.counts.conflict).toBe(1);
      expect(snap.counts.total).toBe(1);
      expect(snap.items[0]!.id).toBe(conflictEdit.id);
      expect(uploadCalls.some((c) => c.name === 'trip.txt')).toBe(true);

      const staged = await harness.driveStagingStore.getConflictByPendingChangeId(conflictEdit.id);
      expect(staged).toMatchObject({
        conflictKind: 'version_conflict',
        source: 'in_app',
        itemId: 'itm_budget',
        itemName: 'budget.md',
        localContentText: 'local mobile edits',
        serverContentText: 'desktop server edits',
        localModifiedAt: '2026-12-23T09:15:00.000Z',
        serverModifiedAt: '2026-12-23T09:10:00.000Z',
        serverWriteEtag: '"w-server-9"',
        serverModifiedDeviceName: 'MacBook Pro',
        serverModifiedSource: 'drive',
      });
      expect(
        formatDriveAttributionLabel(staged?.serverModifiedDeviceName, staged?.serverModifiedSource),
      ).toBe('MacBook Pro (Outpost Drive)');

      // Resolution 1: Keep both leaves server file untouched & uploads canonical conflict copy!
      const keepBoth = await resolveDriveConflictKeepBoth(
        harness.engine,
        harness.driveStagingStore,
        conflictEdit.id,
        {
          durableStore: harness.durableStore,
          localDeviceName: 'Pixel 9',
          nowIso: '2026-12-23T10:00:00.000Z',
        },
      );
      expect(keepBoth?.conflictCopyName).toBe('budget (Conflict from Pixel 9 2026-12-23).md');
      const afterKeepBoth = await harness.engine.flush();
      expect(afterKeepBoth.counts.total).toBe(0);
      expect(await harness.driveStagingStore.listConflicts()).toHaveLength(0);
      expect(
        uploadCalls.some(
          (c) =>
            c.name === 'budget (Conflict from Pixel 9 2026-12-23).md' &&
            c.text === 'local mobile edits',
        ),
      ).toBe(true);

      // Resolution 2: Keep mine replays with latest serverWriteEtag '"w-server-9"'.
      const edit2 = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_budget',
          name: 'budget.md',
          parentId: 'fld_fin',
          textContent: 'second mobile edit',
          baseWriteEtag: '"w-old"',
        },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.conflict).toBe(1);
      await resolveDriveConflictKeepMine(harness.engine, harness.driveStagingStore, edit2.id);
      const afterKeepMine = await harness.engine.flush();
      expect(afterKeepMine.counts.total).toBe(0);
      expect(
        uploadCalls.some(
          (c) =>
            c.name === 'budget.md' &&
            c.collision === 'replace' &&
            c.ifMatch === '"w-server-9"' &&
            c.text === 'second mobile edit',
        ),
      ).toBe(true);

      // Resolution 3: Keep the server's discards the local edit and keeps server's write_etag.
      const edit3 = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_budget',
          name: 'budget.md',
          parentId: 'fld_fin',
          textContent: 'discarded edit',
          baseWriteEtag: '"w-old"',
        },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.conflict).toBe(1);
      const kept = await resolveDriveConflictKeepServer(
        harness.engine,
        harness.driveStagingStore,
        edit3.id,
      );
      expect(kept?.serverWriteEtag).toBe('"w-server-9"');
      expect((await harness.engine.flush()).counts.total).toBe(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('stages edit-vs-remote-delete on 404 and recreates cleanly on Keep mine', async () => {
    const harness = await createDriveQueueHarness();
    try {
      let recreated = false;
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/itm_deleted' && req.method === 'GET') {
          return json({ title: 'Not found' }, 404);
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          recreated = true;
          return json(
            {
              id: 'itm_recreated',
              kind: 'file',
              name: req.searchParams.get('name'),
              write_etag: '"w-new"',
            },
            201,
          );
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const edit = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_deleted',
          name: 'draft.txt',
          parentId: 'fld_1',
          textContent: 'saved on airplane',
          baseWriteEtag: '"w-1"',
        },
        harness.driveStagingStore,
      );
      const conflicted = await harness.engine.flush();
      expect(conflicted.counts.conflict).toBe(1);
      const snap = await harness.driveStagingStore.getConflictByPendingChangeId(edit.id);
      expect(snap?.conflictKind).toBe('edit_vs_remote_delete');
      expect(recreated).toBe(false);

      await resolveDriveConflictKeepMine(harness.engine, harness.driveStagingStore, edit.id);
      const done = await harness.engine.flush();
      expect(done.counts.total).toBe(0);
      expect(recreated).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it('holds structural mutations on older servers lacking drive_mutation_preconditions with "Needs Outpost server 1.1.0 or later"', async () => {
    const harness = await createDriveQueueHarness({
      capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH],
    });
    try {
      await expect(
        enqueueDriveItemRename(harness.engine, {
          itemId: 'itm_1',
          kind: 'file',
          name: 'new.txt',
          previousName: 'old.txt',
          capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH],
        }),
      ).rejects.toThrow(DriveCapabilityRequiredError);

      // Even if a structural mutation was already queued without enqueue-time check,
      // replay holds in waiting_user with the canonical ADR-0037 notice.
      const queuedMove = await enqueueDriveItemMove(harness.engine, harness.durableStore, {
        itemId: 'itm_1',
        kind: 'file',
        name: 'old.txt',
        destinationId: 'fld_2',
      });
      const held = await harness.engine.flush();
      expect(held.counts.waitingUser).toBe(1);
      expect(held.items[0]!.id).toBe(queuedMove.id);
      expect(held.items[0]!.lastErrorCode).toBe(
        DRIVE_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_MUTATION_PRECONDITIONS,
      );
      expect(held.items[0]!.lastError).toBe('Needs Outpost server 1.1.0 or later');
      expect(harness.requests).toHaveLength(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('uses tus v1.0 for offline file creates exceeding maxSimpleUploadBytes', async () => {
    const harness = await createDriveQueueHarness({
      maxSimpleUploadBytes: 16,
      tusChunkBytes: 256 * 1024,
    });
    try {
      const payloadBytes = new Uint8Array(64).fill(65);
      let tusCreated = false;
      let tusPatched = false;
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/uploads' && req.method === 'POST') {
          tusCreated = true;
          expect(req.headers.get('tus-resumable')).toBe('1.0.0');
          expect(req.headers.get('upload-length')).toBe('64');
          return new Response(null, {
            status: 201,
            headers: {
              Location: '/api/v1/uploads/upl_tus_1',
              'Tus-Resumable': '1.0.0',
            },
          });
        }
        if (req.pathname === '/api/v1/uploads/upl_tus_1' && req.method === 'PATCH') {
          tusPatched = true;
          expect(req.rawBody.byteLength).toBe(64);
          return new Response(null, {
            status: 204,
            headers: {
              'Upload-Offset': '64',
              'Tus-Resumable': '1.0.0',
              'X-Outpost-Item-Id': 'itm_big_1',
              ETag: '"w-tus-1"',
            },
          });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const created = await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'video.bin',
          bytes: payloadBytes,
          binaryFiles: harness.binaryFiles,
          filesystem: harness.filesystem,
          pendingUploadsDir: harness.pendingUploadsDir,
        },
        harness.driveStagingStore,
      );
      const snap = await harness.engine.flush();
      expect(snap.counts.total).toBe(0);
      expect(tusCreated).toBe(true);
      expect(tusPatched).toBe(true);
      expect(await harness.driveStagingStore.resolveServerId(created.localItemId)).toBe(
        'itm_big_1',
      );
      expect((await harness.driveStagingStore.getLink(created.localItemId))?.writeEtag).toBe(
        '"w-tus-1"',
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('formats conflict copy names cleanly for files with extensions, extensionless files, and sanitized device names', () => {
    expect(
      formatDriveConflictCopyName('Report.pdf', 'MacBook Pro', '2026-12-23T14:00:00.000Z'),
    ).toBe('Report (Conflict from MacBook Pro 2026-12-23).pdf');
    expect(formatDriveConflictCopyName('README', 'iPhone/Work', '2026-12-23T14:00:00.000Z')).toBe(
      'README (Conflict from iPhone Work 2026-12-23)',
    );
  });

  it('recovers tus HEAD completion headers, resyncs PATCH 409 offset mismatch, and rejects cross-origin Location', async () => {
    const harness = await createDriveQueueHarness({
      maxSimpleUploadBytes: 8,
      tusChunkBytes: 256 * 1024,
    });
    try {
      const payloadBytes = new Uint8Array(32).fill(66);
      let patchAttempts = 0;
      let headCalls = 0;

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/uploads' && req.method === 'POST') {
          return new Response(null, {
            status: 201,
            headers: { Location: '/api/v1/uploads/upl_resync', 'Tus-Resumable': '1.0.0' },
          });
        }
        if (req.pathname === '/api/v1/uploads/upl_resync' && req.method === 'PATCH') {
          patchAttempts += 1;
          if (patchAttempts === 1) {
            return json({ code: 'offset_mismatch', title: 'Offset mismatch' }, 409);
          }
          expect(req.headers.get('upload-offset')).toBe('16');
          return new Response(null, {
            status: 204,
            headers: {
              'Upload-Offset': '32',
              'Tus-Resumable': '1.0.0',
              'X-Outpost-Item-Id': 'itm_resynced',
              ETag: '"w-resync-1"',
            },
          });
        }
        if (req.pathname === '/api/v1/uploads/upl_resync' && req.method === 'HEAD') {
          headCalls += 1;
          return new Response(null, {
            status: 200,
            headers: {
              'Upload-Offset': '16',
              'Upload-Length': '32',
              'Tus-Resumable': '1.0.0',
            },
          });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const created = await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'offset.bin',
          bytes: payloadBytes,
          binaryFiles: harness.binaryFiles,
          filesystem: harness.filesystem,
          pendingUploadsDir: harness.pendingUploadsDir,
        },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(patchAttempts).toBe(2);
      expect(headCalls).toBe(1);
      expect(await harness.driveStagingStore.resolveServerId(created.localItemId)).toBe(
        'itm_resynced',
      );
      expect((await harness.driveStagingStore.getLink(created.localItemId))?.writeEtag).toBe(
        '"w-resync-1"',
      );

      // Cross-origin Location must fail loudly without leaking auth token.
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/uploads' && req.method === 'POST') {
          return new Response(null, {
            status: 201,
            headers: {
              Location: 'https://evil.example.net/steal',
              'Tus-Resumable': '1.0.0',
            },
          });
        }
        return json({ title: 'Should never be called' }, 500);
      });
      await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'evil.bin',
          bytes: payloadBytes,
          binaryFiles: harness.binaryFiles,
          filesystem: harness.filesystem,
          pendingUploadsDir: harness.pendingUploadsDir,
        },
        harness.driveStagingStore,
      );
      const badSnap = await harness.engine.flush();
      expect(badSnap.counts.failed).toBe(1);
      expect(badSnap.items[0]?.lastErrorCode).toBe(DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE);
    } finally {
      await harness.cleanup();
    }
  });

  it('handles offline file & folder create collisions with queued follow-ups across Keep both, Keep the server’s, and Keep mine without touching someone else’s file', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const serverTrashCalls: string[] = [];
      const uploadedCopies: {
        name: string;
        collision: string | null;
        ifMatch: string | null;
        key: string | null;
      }[] = [];

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          const name = req.searchParams.get('name') ?? '';
          const collision = req.searchParams.get('collision');
          const ifMatch = req.headers.get('if-match');
          const key = req.headers.get('idempotency-key');
          uploadedCopies.push({ name, collision, ifMatch, key });
          if (name === 'a.txt' && !collision) {
            return json({ code: 'already_exists', existing_name: 'a.txt' }, 409);
          }
          if (name === 'a.txt' && collision === 'replace') {
            return json(
              { id: 'itm_theirs', kind: 'file', name: 'a.txt', write_etag: '"w-replaced"' },
              200,
            );
          }
          return json({ id: 'itm_my_copy', kind: 'file', name, write_etag: '"w-copy-1"' }, 201);
        }
        if (req.pathname === '/api/v1/drive/items' && req.method === 'GET') {
          return json({
            items: [
              {
                id: 'itm_theirs',
                kind: 'file',
                name: 'a.txt',
                parent_id: null,
                write_etag: '"w-theirs-1"',
                content_sha256: '0000000000000000000000000000000000000000000000000000000000000000',
              },
              {
                id: 'fld_existing',
                kind: 'folder',
                name: 'SharedFolder',
                parent_id: null,
              },
            ],
            has_more: false,
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_theirs/download' && req.method === 'GET') {
          return new Response('theirs content', { status: 200 });
        }
        if (req.pathname === '/api/v1/drive/trash/impact' && req.method === 'POST') {
          return json({ active_share_count: 0 });
        }
        if (req.pathname === '/api/v1/drive/trash' && req.method === 'POST') {
          const ids = (req.body as { item_ids: string[] }).item_ids;
          serverTrashCalls.push(...ids);
          return json({ trashed: ids.length });
        }
        if (req.pathname === '/api/v1/drive/items/folders' && req.method === 'POST') {
          return json({ code: 'already_exists', existing_name: 'SharedFolder' }, 409);
        }
        return json({ title: 'Unexpected' }, 500);
      });

      // Case 1: Create a.txt offline, then trash it -> 409 collision with itm_theirs.
      // Choosing Keep both must NEVER trash itm_theirs; it creates the conflict copy and trashes that copy.
      const create1 = await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        { name: 'a.txt', textContent: 'mine 1' },
        harness.driveStagingStore,
      );
      await enqueueDriveItemTrash(
        harness.engine,
        { itemId: create1.localItemId, name: 'a.txt', kind: 'file' },
        harness.durableStore,
        harness.driveStagingStore,
      );
      const conflict1 = await harness.engine.flush();
      expect(conflict1.counts.conflict).toBe(1);
      // Local ID must NOT be linked to itm_theirs on collision!
      expect(await harness.driveStagingStore.resolveServerId(create1.localItemId)).toBeNull();

      await resolveDriveConflictKeepBoth(
        harness.engine,
        harness.driveStagingStore,
        create1.record.id,
        {
          durableStore: harness.durableStore,
          localDeviceName: 'Pixel 9',
          nowIso: '2026-12-23T12:00:00.000Z',
        },
      );
      const afterKeepBoth = await harness.engine.flush();
      expect(afterKeepBoth.counts.total).toBe(0);
      expect(serverTrashCalls).toEqual(['itm_my_copy']);
      expect(serverTrashCalls).not.toContain('itm_theirs');

      // Case 2: Create a.txt offline, then trash it -> 409 collision -> Keep the server's
      // must discard the queued trash follow-up cleanly without touching itm_theirs or throwing UNIQUE error.
      const create2 = await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        { name: 'a.txt', textContent: 'mine 2' },
        harness.driveStagingStore,
      );
      await enqueueDriveItemTrash(
        harness.engine,
        { itemId: create2.localItemId, name: 'a.txt', kind: 'file' },
        harness.durableStore,
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.conflict).toBe(1);
      await resolveDriveConflictKeepServer(
        harness.engine,
        harness.driveStagingStore,
        create2.record.id,
      );
      const afterKeepServer = await harness.engine.flush();
      expect(afterKeepServer.counts.total).toBe(0);
      expect(serverTrashCalls).toEqual(['itm_my_copy']);

      // Case 3: Create a.txt offline -> 409 collision -> Keep mine rotates Idempotency-Key and replaces itm_theirs.
      const create3 = await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        { name: 'a.txt', textContent: 'mine 3' },
        harness.driveStagingStore,
      );
      const origKey = create3.record.idempotencyKey;
      expect((await harness.engine.flush()).counts.conflict).toBe(1);
      await resolveDriveConflictKeepMine(
        harness.engine,
        harness.driveStagingStore,
        create3.record.id,
      );
      expect((await harness.engine.flush()).counts.total).toBe(0);
      const replaceCall = uploadedCopies.find((c) => c.collision === 'replace');
      expect(replaceCall?.ifMatch).toBe('"w-theirs-1"');
      expect(replaceCall?.key).not.toBe(origKey);

      // Case 4: Folder create collision -> Keep the server's links localFolderId -> fld_existing
      // so queued child file uploads land inside fld_existing!
      const folderCreate = await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        { name: 'SharedFolder' },
        harness.driveStagingStore,
      );
      await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        { name: 'child.txt', parentId: folderCreate.localFolderId, textContent: 'hello child' },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.conflict).toBe(1);
      await resolveDriveConflictKeepServer(
        harness.engine,
        harness.driveStagingStore,
        folderCreate.record.id,
      );
      const afterFolderKeepServer = await harness.engine.flush();
      expect(afterFolderKeepServer.counts.total).toBe(0);
      expect(await harness.driveStagingStore.resolveServerId(folderCreate.localFolderId)).toBe(
        'fld_existing',
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('orders cross-item dependencies (move out of folder before trashing folder, rename before creating same name) and recovers Local Disk path-ETag shifts', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const order: string[] = [];
      let editAttempts = 0;

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/transfer' && req.method === 'POST') {
          order.push('move');
          return json({
            items: [{ id: 'itm_f', kind: 'file', name: 'f.txt', parent_id: 'fld_b' }],
          });
        }
        if (req.pathname === '/api/v1/drive/trash/impact' && req.method === 'POST') {
          return json({ active_share_count: 0 });
        }
        if (req.pathname === '/api/v1/drive/trash' && req.method === 'POST') {
          order.push('trash_a');
          return json({ trashed: 1 });
        }
        if (req.pathname === '/api/v1/drive/items/itm_shifted' && req.method === 'GET') {
          return json({
            id: 'itm_shifted',
            kind: 'file',
            name: 'doc.md',
            parent_id: 'fld_renamed',
            write_etag: '"w-new-path"',
            content_sha256: sha256Hex('original content'),
          });
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          editAttempts += 1;
          if (req.headers.get('if-match') === '"w-old-path"') {
            return json({ code: 'version_conflict' }, 412);
          }
          if (req.headers.get('if-match') === '"w-new-path"') {
            return json({
              id: 'itm_shifted',
              kind: 'file',
              name: 'doc.md',
              write_etag: '"w-after-edit"',
            });
          }
          return json({ title: 'Unexpected ETag' }, 412);
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const moveRec = await enqueueDriveItemMove(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_f',
          kind: 'file',
          name: 'f.txt',
          sourceParentId: 'fld_a',
          destinationId: 'fld_b',
        },
        harness.driveStagingStore,
      );
      const trashRec = await enqueueDriveItemTrash(
        harness.engine,
        { itemId: 'fld_a', name: 'Folder A', kind: 'folder' },
        harness.durableStore,
        harness.driveStagingStore,
      );
      expect(trashRec.dependsOnIds).toContain(moveRec.id);

      // Edit with baseContentSha256 whose path ETag shifted on Local Disk after parent folder rename.
      await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_shifted',
          name: 'doc.md',
          parentId: 'fld_renamed',
          textContent: 'updated content',
          baseWriteEtag: '"w-old-path"',
          baseContentSha256: sha256Hex('original content'),
        },
        harness.driveStagingStore,
      );

      const finalSnap = await harness.engine.flush();
      expect(finalSnap.counts.total).toBe(0);
      expect(order).toEqual(['move', 'trash_a']);
      expect(editAttempts).toBe(2);
    } finally {
      await harness.cleanup();
    }
  });

  it('stages conflict when an S3 202 job fails with source changed and rotates Idempotency-Key on retry', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const seenKeys: string[] = [];
      let jobCalls = 0;

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/itm_s3' && req.method === 'PATCH') {
          seenKeys.push(req.headers.get('idempotency-key') ?? '');
          if (seenKeys.length === 1) {
            return json({ job_id: 'job_fail_1' }, 202);
          }
          return json({ id: 'itm_s3', kind: 'file', name: 'after.txt', write_etag: '"w-ok"' }, 200);
        }
        if (req.pathname === '/api/v1/jobs/job_fail_1' && req.method === 'GET') {
          jobCalls += 1;
          return json({
            id: 'job_fail_1',
            status: 'failed',
            last_error: 'A source item changed during the operation',
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_s3' && req.method === 'GET') {
          return json({
            id: 'itm_s3',
            kind: 'file',
            name: 'before.txt',
            write_etag: '"w-server-latest"',
            last_modified_device_name: 'MacBook Pro',
            last_modified_source: 'drive',
          });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const rename = await enqueueDriveItemRename(
        harness.engine,
        {
          itemId: 'itm_s3',
          kind: 'file',
          name: 'after.txt',
          previousName: 'before.txt',
          expectedWriteEtag: '"w-stale"',
        },
        harness.durableStore,
        harness.driveStagingStore,
      );
      const conflicted = await harness.engine.flush();
      expect(jobCalls).toBe(1);
      expect(conflicted.counts.conflict).toBe(1);

      await resolveDriveConflictKeepMine(harness.engine, harness.driveStagingStore, rename.id);
      const done = await harness.engine.flush();
      expect(done.counts.total).toBe(0);
      expect(seenKeys).toHaveLength(2);
      expect(seenKeys[0]).not.toBe(seenKeys[1]);
    } finally {
      await harness.cleanup();
    }
  });

  it('replays retried folder create with an identical body hash for the same Idempotency-Key and adopts an existing folder on 409', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const seenBodyHashByKey = new Map<string, string>();
      const sentBodies: string[] = [];
      let attempts = 0;

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/folders' && req.method === 'POST') {
          const key = req.headers.get('idempotency-key') ?? '';
          const bodyText = new TextDecoder().decode(req.rawBody);
          const bodyHash = sha256Hex(bodyText);
          sentBodies.push(bodyText);

          // Mirror internal/httpx/idempotency.go: reject body drift on the same Idempotency-Key.
          const prevHash = seenBodyHashByKey.get(key);
          if (prevHash !== undefined && prevHash !== bodyHash) {
            return json(
              {
                code: 'idempotency_key_reused',
                title: 'Idempotency-Key was already used with a different request body.',
              },
              422,
            );
          }
          seenBodyHashByKey.set(key, bodyHash);
          attempts += 1;

          if (attempts === 1) {
            // Simulate a dropped response / 503 after the request reached the server.
            return json({ title: 'Service unavailable' }, 503);
          }
          // Simulate idempotency cache expiry on retry: folder already exists -> 409.
          return json({ code: 'already_exists', existing_name: 'Offline Vault' }, 409);
        }
        if (req.pathname === '/api/v1/drive/items' && req.method === 'GET') {
          return json({
            items: [
              {
                id: 'fld_adopted_1',
                kind: 'folder',
                name: 'Offline Vault',
                parent_id: 'fld_parent',
                path: 'Parent/Offline Vault',
              },
            ],
            has_more: false,
          });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const created = await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        {
          parentId: 'fld_parent',
          name: 'Offline Vault',
        },
        harness.driveStagingStore,
      );

      // First attempt hits 503 and marks createDispatched=true.
      const afterFirst = await harness.engine.flush();
      expect(afterFirst.counts.total).toBe(1);
      expect(attempts).toBe(1);

      // Advance past retry backoff and flush again: retry must send the exact same JSON body
      // (without injecting reuse_existing: true) so Idempotency-Key body-hash validation passes,
      // and the 409 branch adopts the existing folder cleanly.
      harness.advanceClock(10_000);
      const afterRetry = await harness.engine.flush();
      expect(afterRetry.counts.total).toBe(0);
      expect(attempts).toBe(2);
      expect(sentBodies).toHaveLength(2);
      expect(sentBodies[0]).toBe(sentBodies[1]);
      expect(JSON.parse(sentBodies[1] ?? '{}')).not.toHaveProperty('reuse_existing');
      expect(await harness.driveStagingStore.resolveServerId(created.localFolderId)).toBe(
        'fld_adopted_1',
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('transitively blocks grandparent folder Move to Trash behind pending grandchild edits', async () => {
    const harness = await createDriveQueueHarness();
    try {
      await harness.engine.stop();
      await harness.driveStagingStore.upsertLink({
        localId: 'fld_root',
        serverId: 'fld_root',
        kind: 'folder',
        parentId: null,
        name: 'Archive',
      });
      await harness.driveStagingStore.upsertLink({
        localId: 'fld_nested',
        serverId: 'fld_nested',
        kind: 'folder',
        parentId: 'fld_root',
        name: '2026',
      });

      const editRec = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_grandchild',
          name: 'notes.txt',
          parentId: 'fld_nested',
          textContent: 'updated grandchild',
          baseWriteEtag: '"v1:leaf"',
        },
        harness.driveStagingStore,
      );
      const trashRec = await enqueueDriveItemTrash(
        harness.engine,
        {
          itemId: 'fld_root',
          name: 'Archive',
          kind: 'folder',
        },
        harness.durableStore,
        harness.driveStagingStore,
      );
      expect(trashRec.dependsOnIds).toContain(editRec.id);
    } finally {
      await harness.cleanup();
    }
  });

  it('fails closed on POST /api/v1/drive/trash/impact 404-still-exists, 501, and malformed 200 without calling /trash', async () => {
    const harness = await createDriveQueueHarness();
    try {
      await harness.engine.stop();
      await enqueueDriveItemTrash(
        harness.engine,
        { itemId: 'itm_404_exists', name: 'exists.txt', kind: 'file' },
        harness.durableStore,
        harness.driveStagingStore,
      );
      await enqueueDriveItemTrash(
        harness.engine,
        { itemId: 'itm_501', name: 'unimpl.txt', kind: 'file' },
        harness.durableStore,
        harness.driveStagingStore,
      );
      await enqueueDriveItemTrash(
        harness.engine,
        { itemId: 'itm_bad_json', name: 'bad.txt', kind: 'file' },
        harness.durableStore,
        harness.driveStagingStore,
      );

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/trash/impact' && req.method === 'POST') {
          const id = (req.body as { item_ids: string[] }).item_ids[0];
          if (id === 'itm_404_exists') {
            return json({ code: 'not_found', detail: 'Route missing' }, 404);
          }
          if (id === 'itm_501') {
            return new Response('Not Implemented', { status: 501 });
          }
          if (id === 'itm_bad_json') {
            return new Response('{broken', {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
        }
        if (req.pathname === '/api/v1/drive/items/itm_404_exists' && req.method === 'GET') {
          return json({ id: 'itm_404_exists', kind: 'file', name: 'exists.txt' }, 200);
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await harness.engine.start();
      const snap = await harness.engine.flush();
      expect(snap.counts.failed).toBe(3);
      expect(snap.counts.total).toBe(3);
      expect(harness.requests.some((r) => r.pathname === '/api/v1/drive/trash')).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it('never drops queued Trash when impact 404 live GET returns 401, 403, or malformed 200', async () => {
    const harness = await createDriveQueueHarness();
    try {
      await harness.engine.stop();
      await enqueueDriveItemTrash(
        harness.engine,
        { itemId: 'itm_get_403', name: 'forbidden.txt', kind: 'file' },
        harness.durableStore,
        harness.driveStagingStore,
      );
      await enqueueDriveItemTrash(
        harness.engine,
        { itemId: 'itm_get_malformed', name: 'corrupt.txt', kind: 'file' },
        harness.durableStore,
        harness.driveStagingStore,
      );
      await enqueueDriveItemTrash(
        harness.engine,
        { itemId: 'itm_get_401', name: 'unauth.txt', kind: 'file' },
        harness.durableStore,
        harness.driveStagingStore,
      );

      let authGetCalls = 0;
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/trash/impact' && req.method === 'POST') {
          return json({ code: 'not_found', detail: 'Route not found' }, 404);
        }
        if (req.pathname === '/api/v1/drive/items/itm_get_403' && req.method === 'GET') {
          return json({ code: 'forbidden', detail: 'Forbidden' }, 403);
        }
        if (req.pathname === '/api/v1/drive/items/itm_get_malformed' && req.method === 'GET') {
          return new Response('{not-json', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_get_401' && req.method === 'GET') {
          authGetCalls += 1;
          return json({ code: 'unauthenticated', detail: 'Token expired' }, 401);
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await harness.engine.start();
      const snap = await harness.engine.flush();

      // 403 and malformed 200 park `failed`; 401 triggers refresh + retry and stays retained `pending`.
      expect(snap.counts.total).toBe(3);
      expect(snap.counts.failed).toBe(2);
      expect(snap.counts.waitingRetry).toBe(1);
      expect(authGetCalls).toBe(2);
      expect(harness.requests.some((r) => r.pathname === '/api/v1/drive/trash')).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it('blocks grandparent folder Trash behind grandchild edits via cacheStore AND replay-time ancestor walk without hand-seeded folder links, and joins local/server folder aliases', async () => {
    const harness = await createDriveQueueHarness();
    try {
      await harness.engine.stop();

      // Case A: cached drive_search_items resolves server folder chain A -> B -> C.txt at enqueue time.
      await harness.cacheStore.withTransaction(async (tx) => {
        await upsertDriveSearchItemsTx(tx, [
          {
            id: 'fld_a',
            kind: 'folder',
            name: 'A',
            path: 'A',
            size_bytes: 0,
            starred: false,
            hidden: false,
            tags: [],
            modified_at: '2026-12-23T09:00:00Z',
          },
          {
            id: 'fld_b',
            parent_id: 'fld_a',
            kind: 'folder',
            name: 'B',
            path: 'A/B',
            size_bytes: 0,
            starred: false,
            hidden: false,
            tags: [],
            modified_at: '2026-12-23T09:00:00Z',
          },
        ]);
      });
      const editCached = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_c',
          name: 'c.txt',
          parentId: 'fld_b',
          textContent: 'edited c',
          baseWriteEtag: '"v1:c"',
        },
        harness.driveStagingStore,
      );
      const trashCached = await enqueueDriveItemTrash(
        harness.engine,
        {
          itemId: 'fld_a',
          name: 'A',
          kind: 'folder',
          cacheStore: harness.cacheStore,
        },
        harness.durableStore,
        harness.driveStagingStore,
      );
      expect(trashCached.dependsOnIds).toContain(editCached.id);

      // Case B: local folder ID synced to server ID (alias join) blocks Trash on server ID.
      await harness.driveStagingStore.upsertLink({
        localId: 'local_drv_fld_synced',
        serverId: 'fld_synced_srv',
        kind: 'folder',
        parentId: null,
        name: 'Synced',
      });
      const editUnderLocal = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_under_local',
          name: 'inside.txt',
          parentId: 'local_drv_fld_synced',
          textContent: 'inside local folder',
          baseWriteEtag: '"v1:in"',
        },
        harness.driveStagingStore,
      );
      const trashByServerId = await enqueueDriveItemTrash(
        harness.engine,
        { itemId: 'fld_synced_srv', name: 'Synced', kind: 'folder' },
        harness.durableStore,
        harness.driveStagingStore,
      );
      expect(trashByServerId.dependsOnIds).toContain(editUnderLocal.id);

      // Clear Case A & B rows before Case C.
      await harness.engine.discardItem(trashCached.id);
      await harness.engine.discardItem(editCached.id);
      await harness.engine.discardItem(trashByServerId.id);
      await harness.engine.discardItem(editUnderLocal.id);

      // Case C: NO folder links in durable.db AND NO cacheStore rows -> replay-time walk discovers
      // fld_uncached_b -> fld_uncached_a and defers Trash until grandchild edit finishes!
      const order: string[] = [];
      let editBusyOnce = false;
      await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_uncached_c',
          name: 'deep.txt',
          parentId: 'fld_uncached_b',
          textContent: 'deep v2',
          baseWriteEtag: '"v1:deep"',
        },
        harness.driveStagingStore,
      );
      await enqueueDriveItemTrash(
        harness.engine,
        { itemId: 'fld_uncached_a', name: 'UncachedA', kind: 'folder' },
        harness.durableStore,
        harness.driveStagingStore,
      );

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/fld_uncached_b' && req.method === 'GET') {
          return json({
            id: 'fld_uncached_b',
            kind: 'folder',
            name: 'UncachedB',
            parent_id: 'fld_uncached_a',
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_uncached_c' && req.method === 'GET') {
          return json({
            id: 'itm_uncached_c',
            kind: 'file',
            name: 'deep.txt',
            parent_id: 'fld_uncached_b',
            write_etag: '"v1:deep"',
          });
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          if (!editBusyOnce) {
            editBusyOnce = true;
            return json({ code: 'storage_job_conflict', detail: 'Busy' }, 409);
          }
          order.push('edit_deep');
          return json({
            id: 'itm_uncached_c',
            kind: 'file',
            name: 'deep.txt',
            parent_id: 'fld_uncached_b',
            write_etag: '"v2:deep"',
          });
        }
        if (req.pathname === '/api/v1/drive/trash/impact' && req.method === 'POST') {
          return json({ active_share_count: 0, affected_item_count: 0 });
        }
        if (req.pathname === '/api/v1/drive/trash' && req.method === 'POST') {
          order.push('trash_a');
          return new Response(null, { status: 204 });
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      await harness.engine.start();
      await harness.engine.flush();
      expect(order).toEqual([]); // edit_deep hit 409 busy; trash_a MUST have waited!
      harness.advanceClock(2_000);
      const done = await harness.engine.flush();
      expect(done.counts.total).toBe(0);
      expect(order).toEqual(['edit_deep', 'trash_a']);
    } finally {
      await harness.cleanup();
    }
  });

  it('matches Rust format_conflict_copy_name across fallback casing, (2)-(100) attempts, dotfiles, sanitization, and UTF-8 255-byte clamping', () => {
    const utf8Len = (s: string) => new TextEncoder().encode(s).byteLength;

    // Empty / whitespace / null / undefined device_name falls back to exact "This device" casing.
    for (const emptyDevice of [undefined, null, '', '   ', '/\\:*?"<>|']) {
      expect(formatDriveConflictCopyName('budget.xlsx', emptyDevice, '2026-12-01')).toBe(
        'budget (Conflict from This device 2026-12-01).xlsx',
      );
    }

    // Attempt suffix progression: attempt=0 -> base, attempt=1 -> (2), attempt=99 -> (100).
    expect(formatDriveConflictCopyName('budget.xlsx', 'ThinkPad X1', '2026-12-23', 0)).toBe(
      'budget (Conflict from ThinkPad X1 2026-12-23).xlsx',
    );
    expect(formatDriveConflictCopyName('budget.xlsx', 'ThinkPad/X1:Home', '2026-12-23', 1)).toBe(
      'budget (Conflict from ThinkPad X1 Home 2026-12-23) (2).xlsx',
    );
    expect(formatDriveConflictCopyName('budget.xlsx', 'ThinkPad X1', '2026-12-23', 99)).toBe(
      'budget (Conflict from ThinkPad X1 2026-12-23) (100).xlsx',
    );

    // Dotfiles & extensionless files match Rust identically.
    expect(formatDriveConflictCopyName('Makefile', 'Laptop', '2026-12-23', 0)).toBe(
      'Makefile (Conflict from Laptop 2026-12-23)',
    );
    expect(formatDriveConflictCopyName('.env', 'Laptop', '2026-12-23', 0)).toBe(
      '.env (Conflict from Laptop 2026-12-23)',
    );
    expect(formatDriveConflictCopyName('.eslintrc.json', 'Laptop', '2026-12-23', 0)).toBe(
      '.eslintrc (Conflict from Laptop 2026-12-23).json',
    );

    // Multi-byte UTF-8 (3-byte CJK & 4-byte emoji) clamps cleanly to <= 255 UTF-8 bytes preserving extension.
    const cjk73 = `${'日'.repeat(73)}.txt`;
    const cjkCopy0 = formatDriveConflictCopyName(cjk73, '', '2026-12-01', 0);
    expect(cjkCopy0).toBe(`${'日'.repeat(70)} (Conflict from This device 2026-12-01).txt`);
    expect(utf8Len(cjkCopy0)).toBeLessThanOrEqual(255);

    const cjkCopy1 = formatDriveConflictCopyName(cjk73, '', '2026-12-01', 1);
    expect(cjkCopy1).toBe(`${'日'.repeat(69)} (Conflict from This device 2026-12-01) (2).txt`);
    expect(utf8Len(cjkCopy1)).toBeLessThanOrEqual(255);

    const emoji60 = `${'😀'.repeat(60)}.md`;
    const emojiCopy = formatDriveConflictCopyName(emoji60, 'Phone', '2026-12-01', 0);
    expect(emojiCopy.endsWith(' (Conflict from Phone 2026-12-01).md')).toBe(true);
    expect(utf8Len(emojiCopy)).toBeLessThanOrEqual(255);
    // Must not split a UTF-16 surrogate pair.
    expect(emojiCopy).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );

    // Overlong extension (>= 255 bytes with suffix) drops extension cleanly and stays <= 255 bytes.
    const hugeExtName = `file.${'x'.repeat(240)}`;
    const hugeExtCopy = formatDriveConflictCopyName(hugeExtName, 'Phone', '2026-12-01', 0);
    expect(utf8Len(hugeExtCopy)).toBeLessThanOrEqual(255);
    expect(hugeExtCopy.endsWith(' (Conflict from Phone 2026-12-01)')).toBe(true);
  });

  it('uses the source item ETag (not the colliding target serverWriteEtag) on ITEM_RENAME name_collision Keep both for both in-app and imported conflicts', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const patchIfMatches: { id: string; name: string; ifMatch: string | null }[] = [];

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/itm_src_native' && req.method === 'PATCH') {
          const body = req.body as { name: string };
          const ifMatch = req.headers.get('if-match');
          patchIfMatches.push({ id: 'itm_src_native', name: body.name, ifMatch });
          // Server rejects if client sent the colliding target's ETag instead of source's ETag!
          if (ifMatch !== '"v1:source-native-etag"') {
            return json({ code: 'version_conflict', detail: 'Wrong ETag' }, 412);
          }
          return json({
            id: 'itm_src_native',
            kind: 'file',
            name: body.name,
            write_etag: '"v1:source-native-renamed"',
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_src_inapp' && req.method === 'PATCH') {
          const body = req.body as { name: string };
          const ifMatch = req.headers.get('if-match');
          patchIfMatches.push({ id: 'itm_src_inapp', name: body.name, ifMatch });
          if (body.name === 'target.md') {
            return json({ code: 'already_exists', existing_name: 'target.md' }, 409);
          }
          if (ifMatch !== '"v1:source-inapp-etag"') {
            return json({ code: 'version_conflict', detail: 'Wrong ETag' }, 412);
          }
          return json({
            id: 'itm_src_inapp',
            kind: 'file',
            name: body.name,
            write_etag: '"v1:source-inapp-renamed"',
          });
        }
        if (req.pathname === '/api/v1/drive/items' && req.method === 'GET') {
          return json({
            items: [
              {
                id: 'itm_colliding_target',
                kind: 'file',
                name: 'target.md',
                parent_id: 'fld_docs',
                write_etag: '"v1:colliding-target-etag"',
                last_modified_device_name: 'Web Browser',
                last_modified_source: 'web',
              },
            ],
            has_more: false,
          });
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      // Case 1: Imported/native ITEM_RENAME name_collision where conflict.serverWriteEtag holds
      // the colliding target item's ETag and payload.expectedWriteEtag holds the source item's ETag.
      await harness.durableStore.enqueuePendingChange({
        id: 'chg_fp_rename_collision',
        itemKey: 'drive:itm_src_native',
        entityType: 'drive',
        entityId: 'itm_src_native',
        action: DRIVE_PENDING_ACTIONS.ITEM_RENAME,
        idempotencyKey: 'idem-native-rename-1',
        ifMatch: '"v1:source-native-etag"',
        status: 'conflict',
        payload: {
          itemId: 'itm_src_native',
          kind: 'file',
          name: 'target.md',
          previousName: 'draft.md',
          parentId: 'fld_docs',
          expectedWriteEtag: '"v1:source-native-etag"',
          localModifiedAt: '2026-12-01T10:00:00Z',
          localDeviceName: 'iPhone 16',
        },
        createdAt: '2026-12-01T10:00:00Z',
      });
      await harness.driveStagingStore.saveConflict({
        pendingChangeId: 'chg_fp_rename_collision',
        conflictId: 'cnf_fp_rename_1',
        source: 'ios_file_provider',
        conflictKind: 'name_collision',
        itemId: 'itm_src_native',
        itemKind: 'file',
        itemName: 'target.md',
        parentId: 'fld_docs',
        localModifiedAt: '2026-12-01T10:00:00Z',
        localDeviceName: 'iPhone 16',
        serverWriteEtag: '"v1:colliding-target-etag"',
        serverModifiedDeviceName: 'Office Desktop',
        serverModifiedSource: 'desktop',
      });

      const resolvedNative = await resolveDriveConflictKeepBoth(
        harness.engine,
        harness.driveStagingStore,
        'chg_fp_rename_collision',
        {
          durableStore: harness.durableStore,
          localDeviceName: 'iPhone 16',
          nowIso: '2026-12-01T12:00:00Z',
        },
      );
      expect(resolvedNative?.conflictCopyName).toBe(
        'target (Conflict from iPhone 16 2026-12-01).md',
      );

      await harness.engine.start();
      const afterNative = await harness.engine.flush();
      expect(afterNative.counts.total).toBe(0);
      expect(patchIfMatches).toContainEqual({
        id: 'itm_src_native',
        name: 'target (Conflict from iPhone 16 2026-12-01).md',
        ifMatch: '"v1:source-native-etag"',
      });

      // Case 2: In-app ITEM_RENAME 409 name_collision -> Keep both succeeds on first try with source ETag.
      const inAppRename = await enqueueDriveItemRename(
        harness.engine,
        {
          itemId: 'itm_src_inapp',
          kind: 'file',
          name: 'target.md',
          previousName: 'mine.md',
          parentId: 'fld_docs',
          expectedWriteEtag: '"v1:source-inapp-etag"',
        },
        harness.durableStore,
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.conflict).toBe(1);
      const stagedInApp = await harness.driveStagingStore.getConflictByPendingChangeId(
        inAppRename.id,
      );
      expect(stagedInApp?.serverWriteEtag).toBe('"v1:colliding-target-etag"');

      await resolveDriveConflictKeepBoth(
        harness.engine,
        harness.driveStagingStore,
        inAppRename.id,
        {
          durableStore: harness.durableStore,
          localDeviceName: 'Pixel 9',
          nowIso: '2026-12-01T12:00:00Z',
        },
      );
      const afterInApp = await harness.engine.flush();
      expect(afterInApp.counts.total).toBe(0);
      expect(patchIfMatches).toContainEqual({
        id: 'itm_src_inapp',
        name: 'target (Conflict from Pixel 9 2026-12-01).md',
        ifMatch: '"v1:source-inapp-etag"',
      });
    } finally {
      await harness.cleanup();
    }
  });

  it('supports ITEM_MOVE Keep both with destination 409 (2) retry and preserves source ETag on Keep the server’s', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const steps: string[] = [];
      let moveDestConflictOnce = false;

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/transfer' && req.method === 'POST') {
          const body = req.body as {
            item_ids?: string[];
            destination_id?: string;
            expected_write_etag?: Record<string, string>;
          };
          const movedId = body.item_ids?.[0];
          const etag = movedId ? body.expected_write_etag?.[movedId] : undefined;
          steps.push(`move:${etag ?? 'none'}`);
          if (etag === '"v1:mv-1"') {
            return json({ code: 'already_exists', detail: 'Collision in Dest' }, 409);
          }
          if (etag === '"v1:mv-2"' && !moveDestConflictOnce) {
            // Simulate conflict copy name (attempt 0) already existing in Dest!
            moveDestConflictOnce = true;
            return json({ code: 'already_exists', detail: 'Copy 0 already in Dest' }, 409);
          }
          if (etag === '"v1:mv-3"') {
            return json({
              items: [
                {
                  id: 'itm_mv',
                  kind: 'file',
                  name: 'deck (Conflict from MacBook 2026-12-01) (2).pdf',
                  parent_id: 'fld_dest',
                  write_etag: '"v1:mv-4"',
                },
              ],
            });
          }
          return json({ code: 'version_conflict', detail: `Unexpected ETag ${etag}` }, 412);
        }
        if (req.pathname === '/api/v1/drive/items/itm_mv' && req.method === 'PATCH') {
          const body = req.body as { name: string };
          const ifMatch = req.headers.get('if-match');
          steps.push(`rename:${body.name}:${ifMatch ?? 'none'}`);
          if (
            body.name === 'deck (Conflict from MacBook 2026-12-01).pdf' &&
            ifMatch === '"v1:mv-1"'
          ) {
            return json({
              id: 'itm_mv',
              kind: 'file',
              name: body.name,
              parent_id: 'fld_src',
              write_etag: '"v1:mv-2"',
            });
          }
          if (
            body.name === 'deck (Conflict from MacBook 2026-12-01) (2).pdf' &&
            ifMatch === '"v1:mv-2"'
          ) {
            return json({
              id: 'itm_mv',
              kind: 'file',
              name: body.name,
              parent_id: 'fld_src',
              write_etag: '"v1:mv-3"',
            });
          }
          return json({ code: 'version_conflict', detail: 'Unexpected rename' }, 412);
        }
        if (req.pathname === '/api/v1/drive/items' && req.method === 'GET') {
          return json({
            items: [
              {
                id: 'itm_dest_other',
                kind: 'file',
                name: 'deck.pdf',
                parent_id: 'fld_dest',
                write_etag: '"v1:dest-other-etag"',
              },
            ],
            has_more: false,
          });
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      const moveRec = await enqueueDriveItemMove(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_mv',
          kind: 'file',
          name: 'deck.pdf',
          sourceParentId: 'fld_src',
          destinationId: 'fld_dest',
          expectedWriteEtag: '"v1:mv-1"',
        },
        harness.driveStagingStore,
      );

      await harness.engine.start();
      expect((await harness.engine.flush()).counts.conflict).toBe(1);

      const resolved = await resolveDriveConflictKeepBoth(
        harness.engine,
        harness.driveStagingStore,
        moveRec.id,
        {
          durableStore: harness.durableStore,
          localDeviceName: 'MacBook',
          nowIso: '2026-12-01T12:00:00Z',
        },
      );
      expect(resolved?.conflictCopyName).toBe('deck (Conflict from MacBook 2026-12-01).pdf');
      const done = await harness.engine.flush();
      expect(done.counts.total).toBe(0);
      expect(steps).toEqual([
        'move:"v1:mv-1"',
        'rename:deck (Conflict from MacBook 2026-12-01).pdf:"v1:mv-1"',
        'move:"v1:mv-2"',
        'rename:deck (Conflict from MacBook 2026-12-01) (2).pdf:"v1:mv-2"',
        'move:"v1:mv-3"',
      ]);
      const finalLink = await harness.driveStagingStore.getLink('itm_mv');
      expect(finalLink?.parentId).toBe('fld_dest');
      expect(finalLink?.writeEtag).toBe('"v1:mv-4"');

      // Also verify Keep the server's on ITEM_MOVE name_collision does NOT overwrite
      // the source item's cached write_etag with the colliding destination item's ETag.
      const moveKeepServer = await enqueueDriveItemMove(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_mv_keep_srv',
          kind: 'file',
          name: 'deck.pdf',
          sourceParentId: 'fld_src',
          destinationId: 'fld_dest',
          expectedWriteEtag: '"v1:mv-1"',
        },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.conflict).toBe(1);
      await resolveDriveConflictKeepServer(
        harness.engine,
        harness.driveStagingStore,
        moveKeepServer.id,
      );
      expect((await harness.engine.flush()).counts.total).toBe(0);
      const preservedLink = await harness.driveStagingStore.getLink('itm_mv_keep_srv');
      expect(preservedLink?.writeEtag).toBe('"v1:mv-1"');
      expect(preservedLink?.writeEtag).not.toBe('"v1:dest-other-etag"');
    } finally {
      await harness.cleanup();
    }
  });

  it('preserves imported Files-app local staged bytes across transient 503 retries on Keep both', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const localBytes = new TextEncoder().encode('User offline edits from Apple Files');
      const localRelPath = 'drive-conflicts/fp_cnf_503/local-Spec.md';
      const serverRelPath = 'drive-conflicts/fp_cnf_503/server-Spec.md';
      await harness.filesystem.ensureDir(
        path.join(harness.pendingUploadsDir, 'drive-conflicts', 'fp_cnf_503'),
      );
      await harness.binaryFiles.writeBytes(
        path.join(harness.pendingUploadsDir, localRelPath),
        localBytes,
      );
      await harness.binaryFiles.writeBytes(
        path.join(harness.pendingUploadsDir, serverRelPath),
        new TextEncoder().encode('Server copy'),
      );

      await harness.durableStore.enqueuePendingChange({
        id: 'chg_fp_503_edit',
        itemKey: 'drive:itm_fp_503',
        entityType: 'drive',
        entityId: 'itm_fp_503',
        action: DRIVE_PENDING_ACTIONS.FILE_EDIT,
        idempotencyKey: 'idem-fp-503',
        ifMatch: '"v1:old"',
        status: 'conflict',
        payload: {
          itemId: 'itm_fp_503',
          name: 'Spec.md',
          parentId: null,
          mimeType: 'text/markdown',
          byteSize: localBytes.byteLength,
          contentSha256: sha256Hex('User offline edits from Apple Files'),
          localRelPath,
          baseWriteEtag: '"v1:old"',
          localModifiedAt: '2026-12-01T10:00:00Z',
          localDeviceName: 'iPhone 16',
        },
        createdAt: '2026-12-01T10:00:00Z',
      });
      await harness.driveStagingStore.saveConflict({
        pendingChangeId: 'chg_fp_503_edit',
        conflictId: 'fp_cnf_503',
        source: 'ios_file_provider',
        conflictKind: 'version_conflict',
        itemId: 'itm_fp_503',
        itemKind: 'file',
        itemName: 'Spec.md',
        parentId: null,
        mimeType: 'text/markdown',
        localRelPath,
        localContentSha256: sha256Hex('User offline edits from Apple Files'),
        localByteSize: localBytes.byteLength,
        localModifiedAt: '2026-12-01T10:00:00Z',
        localDeviceName: 'iPhone 16',
        serverRelPath,
        serverWriteEtag: '"v1:server"',
      });

      let attempts = 0;
      let uploadedText = '';
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          attempts += 1;
          if (attempts === 1) {
            return json({ title: 'Service unavailable' }, 503);
          }
          uploadedText = new TextDecoder().decode(req.rawBody);
          return json(
            {
              id: 'itm_fp_503_copy',
              kind: 'file',
              name: req.searchParams.get('name'),
              write_etag: '"v1:copy-ok"',
            },
            201,
          );
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      await resolveDriveConflictKeepBoth(
        harness.engine,
        harness.driveStagingStore,
        'chg_fp_503_edit',
        {
          durableStore: harness.durableStore,
          localDeviceName: 'iPhone 16',
          nowIso: '2026-12-01T12:00:00Z',
          filesystem: harness.filesystem,
          pendingUploadsDir: harness.pendingUploadsDir,
        },
      );

      // Server comparison copy is cleaned up, while local staged copy remains intact for retries!
      expect(
        await harness.filesystem.exists(path.join(harness.pendingUploadsDir, serverRelPath)),
      ).toBe(false);
      expect(
        await harness.filesystem.exists(path.join(harness.pendingUploadsDir, localRelPath)),
      ).toBe(true);

      await harness.engine.start();
      const firstPass = await harness.engine.flush();
      expect(firstPass.counts.failed).toBe(0);
      expect(firstPass.counts.total).toBe(1);
      harness.advanceClock(5_000);
      const secondPass = await harness.engine.flush();
      expect(secondPass.counts.total).toBe(0);
      expect(attempts).toBe(2);
      expect(uploadedText).toBe('User offline edits from Apple Files');
    } finally {
      await harness.cleanup();
    }
  });

  it('handles rename 412 with queued follow-up edit cleanly across Keep the server’s and Keep both without overwriting server bytes', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const uploads: { name: string; collision: string | null; text: string }[] = [];
      let patchCount = 0;

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/itm_ren_srv' && req.method === 'PATCH') {
          patchCount += 1;
          return json({ code: 'version_conflict' }, 412);
        }
        if (req.pathname === '/api/v1/drive/items/itm_ren_srv' && req.method === 'GET') {
          return json({
            id: 'itm_ren_srv',
            kind: 'file',
            name: 'report.md',
            parent_id: null,
            write_etag: '"v1:server-latest"',
            content_sha256: sha256Hex('authoritative server bytes'),
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_ren_both' && req.method === 'PATCH') {
          patchCount += 1;
          return json({ code: 'version_conflict' }, 412);
        }
        if (req.pathname === '/api/v1/drive/items/itm_ren_both' && req.method === 'GET') {
          return json({
            id: 'itm_ren_both',
            kind: 'file',
            name: 'notes.md',
            parent_id: null,
            write_etag: '"v1:notes-server"',
            content_sha256: sha256Hex('server notes'),
          });
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          uploads.push({
            name: req.searchParams.get('name') ?? '',
            collision: req.searchParams.get('collision'),
            text: new TextDecoder().decode(req.rawBody),
          });
          return json(
            {
              id: 'itm_notes_copy',
              kind: 'file',
              name: req.searchParams.get('name'),
              write_etag: '"v1:notes-copy"',
            },
            201,
          );
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      // Case 1: Rename 412 + queued follow-up edit -> Keep the server's discards the follow-up edit!
      const ren1 = await enqueueDriveItemRename(
        harness.engine,
        {
          itemId: 'itm_ren_srv',
          kind: 'file',
          name: 'report-renamed.md',
          previousName: 'report.md',
          expectedWriteEtag: '"v1:old"',
        },
        harness.durableStore,
        harness.driveStagingStore,
      );
      await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_ren_srv',
          name: 'report-renamed.md',
          textContent: 'stale local overwrite that must be dropped',
          baseWriteEtag: '"v1:old"',
        },
        harness.driveStagingStore,
      );
      await harness.engine.start();
      expect((await harness.engine.flush()).counts.conflict).toBe(1);

      await resolveDriveConflictKeepServer(harness.engine, harness.driveStagingStore, ren1.id);
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(uploads).toEqual([]);

      // Case 2: Rename 412 + queued follow-up edit -> Keep both uploads a separate conflict copy
      // and leaves the server file untouched (no second PATCH and no collision=replace upload)!
      const ren2 = await enqueueDriveItemRename(
        harness.engine,
        {
          itemId: 'itm_ren_both',
          kind: 'file',
          name: 'notes-renamed.md',
          previousName: 'notes.md',
          expectedWriteEtag: '"v1:old"',
        },
        harness.durableStore,
        harness.driveStagingStore,
      );
      await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_ren_both',
          name: 'notes-renamed.md',
          textContent: 'my local notes edit',
          baseWriteEtag: '"v1:old"',
        },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.conflict).toBe(1);
      const patchesBeforeKeepBoth = patchCount;

      await resolveDriveConflictKeepBoth(harness.engine, harness.driveStagingStore, ren2.id, {
        durableStore: harness.durableStore,
        localDeviceName: 'Pixel 9',
        nowIso: '2026-12-01T12:00:00Z',
      });
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(patchCount).toBe(patchesBeforeKeepBoth);
      expect(uploads).toEqual([
        {
          name: 'notes-renamed (Conflict from Pixel 9 2026-12-01).md',
          collision: null,
          text: 'my local notes edit',
        },
      ]);
    } finally {
      await harness.cleanup();
    }
  });

  it('remaps queued follow-ups onto the conflict copy after edit_vs_remote_delete and falls back to surviving parent/root when parent folder was also deleted', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const uploadedParents: (string | null)[] = [];
      let renamedNewCopyId: string | null = null;
      let renamedTo: string | null = null;

      await harness.driveStagingStore.upsertLink({
        localId: 'fld_deleted_parent',
        serverId: 'fld_deleted_parent',
        kind: 'folder',
        parentId: 'fld_surviving_grandparent',
        name: 'DeletedSubfolder',
      });

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/itm_del_file' && req.method === 'GET') {
          return json({ code: 'not_found' }, 404);
        }
        if (req.pathname === '/api/v1/drive/items/fld_deleted_parent' && req.method === 'GET') {
          return json({ code: 'not_found' }, 404);
        }
        if (
          req.pathname === '/api/v1/drive/items/fld_surviving_grandparent' &&
          req.method === 'GET'
        ) {
          return json({
            id: 'fld_surviving_grandparent',
            kind: 'folder',
            name: 'Grandparent',
            parent_id: null,
          });
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          const parentId = req.searchParams.get('parent_id');
          uploadedParents.push(parentId);
          if (parentId === 'fld_deleted_parent') {
            return json({ code: 'not_found', detail: 'Parent folder not found' }, 404);
          }
          return json(
            {
              id: 'itm_resurrected_copy',
              kind: 'file',
              name: req.searchParams.get('name'),
              parent_id: parentId,
              write_etag: '"v1:copy-1"',
            },
            201,
          );
        }
        if (req.pathname === '/api/v1/drive/items/itm_resurrected_copy' && req.method === 'PATCH') {
          renamedNewCopyId = 'itm_resurrected_copy';
          renamedTo = (req.body as { name: string }).name;
          expect(req.headers.get('if-match')).toBe('"v1:copy-1"');
          return json({
            id: 'itm_resurrected_copy',
            kind: 'file',
            name: renamedTo,
            parent_id: 'fld_surviving_grandparent',
            write_etag: '"v1:copy-2"',
          });
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      const edit = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_del_file',
          name: 'orphan.md',
          parentId: 'fld_deleted_parent',
          textContent: 'edited while parent and file deleted',
          baseWriteEtag: '"v1:orig"',
        },
        harness.driveStagingStore,
      );
      await enqueueDriveItemRename(
        harness.engine,
        {
          itemId: 'itm_del_file',
          kind: 'file',
          name: 'rescued.md',
          previousName: 'orphan.md',
          parentId: 'fld_deleted_parent',
          expectedWriteEtag: '"v1:orig"',
        },
        harness.durableStore,
        harness.driveStagingStore,
      );

      await harness.engine.start();
      expect((await harness.engine.flush()).counts.conflict).toBe(1);

      await resolveDriveConflictKeepBoth(harness.engine, harness.driveStagingStore, edit.id, {
        durableStore: harness.durableStore,
        localDeviceName: 'Pixel 9',
        nowIso: '2026-12-01T12:00:00Z',
      });
      const done = await harness.engine.flush();
      expect(done.counts.total).toBe(0);
      expect(uploadedParents).toEqual(['fld_deleted_parent', 'fld_surviving_grandparent']);
      expect(renamedNewCopyId).toBe('itm_resurrected_copy');
      expect(renamedTo).toBe('rescued.md');
    } finally {
      await harness.cleanup();
    }
  });

  it('persists folded FILE_CREATE payload durably before discarding follow-up edits (crash-safe Keep both)', async () => {
    const harness = await createDriveQueueHarness();
    try {
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          return json({ code: 'already_exists', existing_name: 'draft.txt' }, 409);
        }
        if (req.pathname === '/api/v1/drive/items' && req.method === 'GET') {
          return json({
            items: [
              {
                id: 'itm_srv_draft',
                kind: 'file',
                name: 'draft.txt',
                parent_id: null,
                write_etag: '"v1:srv"',
                content_sha256: sha256Hex('server draft'),
              },
            ],
            has_more: false,
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_srv_draft/download' && req.method === 'GET') {
          return new Response('server draft', { status: 200 });
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      const created = await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        { name: 'draft.txt', textContent: 'v1 initial' },
        harness.driveStagingStore,
      );
      await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        { itemId: created.localItemId, name: 'draft.txt', textContent: 'v2 newest' },
        harness.driveStagingStore,
      );
      await harness.engine.start();
      expect((await harness.engine.flush()).counts.conflict).toBe(1);

      // Simulate a crash during engine.discardItem: the folded v2 payload MUST already
      // be persisted on the FILE_CREATE row before discardItem is ever called!
      const crashingEngine = {
        ...harness.engine,
        discardItem: async () => {
          throw new Error('simulated crash during discard');
        },
      };
      await expect(
        resolveDriveConflictKeepBoth(crashingEngine, harness.driveStagingStore, created.record.id, {
          durableStore: harness.durableStore,
          localDeviceName: 'Pixel 9',
          nowIso: '2026-12-01T12:00:00Z',
        }),
      ).rejects.toThrow('simulated crash during discard');

      const persistedCreate = await harness.durableStore.getPendingChangeById(created.record.id);
      const persistedPayload = persistedCreate?.payload as { inlineTextContent?: string };
      expect(persistedPayload.inlineTextContent).toBe('v2 newest');
    } finally {
      await harness.cleanup();
    }
  });

  it('clamps staged and server conflict copy filenames by UTF-8 bytes for Linux/Android NAME_MAX safety', async () => {
    const longCjkName = `${'日'.repeat(73)}.txt`; // 223 UTF-8 bytes (77 UTF-16 code units)
    const serverText = 'remote version bytes';
    const harness = await createDriveQueueHarness();
    try {
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          return json(
            {
              code: 'version_conflict',
              detail: 'The existing file changed.',
              existing_name: longCjkName,
              etag: '"v1:cjk-remote"',
            },
            412,
            { ETag: '"v1:cjk-remote"' },
          );
        }
        if (req.pathname === '/api/v1/drive/items/itm_cjk_1' && req.method === 'GET') {
          return json({
            id: 'itm_cjk_1',
            name: longCjkName,
            kind: 'file',
            parent_id: null,
            write_etag: '"v1:cjk-remote"',
            content_sha256: sha256Hex(serverText),
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_cjk_1/download' && req.method === 'GET') {
          return new Response(serverText, {
            status: 200,
            headers: { ETag: '"v1:cjk-remote"' },
          });
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      const queued = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_cjk_1',
          name: longCjkName,
          bytes: new TextEncoder().encode('local cjk bytes'),
          baseWriteEtag: '"v1:cjk-1"',
          binaryFiles: harness.binaryFiles,
          filesystem: harness.filesystem,
          pendingUploadsDir: harness.pendingUploadsDir,
        },
        harness.driveStagingStore,
      );
      const localRelPath = (queued.payload as { localRelPath?: string }).localRelPath;
      expect(localRelPath).toBeTruthy();
      const localBasename = localRelPath!.split('/').pop()!;
      // Include 41-byte `.<uuid>.tmp` atomic-write suffix to enforce Linux/Android 255-byte NAME_MAX.
      expect(new TextEncoder().encode(localBasename).byteLength + 41).toBeLessThanOrEqual(255);

      await harness.engine.start();
      expect((await harness.engine.flush()).counts.conflict).toBe(1);

      const conflicts = await harness.driveStagingStore.listConflicts();
      expect(conflicts).toHaveLength(1);
      const serverRelPath = conflicts[0]!.serverRelPath;
      expect(serverRelPath).toBeTruthy();
      const serverBasename = serverRelPath!.split('/').pop()!;
      expect(new TextEncoder().encode(serverBasename).byteLength + 41).toBeLessThanOrEqual(255);
    } finally {
      await harness.cleanup();
    }
  });

  it('resolves two-table Drive ancestry via driveStore.readParentMap() across bulk-only links, bulk-over-search precedence, and "" vs null root normalization across all 6 enqueueDrive* helpers', async () => {
    const harness = await createDriveQueueHarness();
    try {
      await harness.engine.stop();

      // Seed bulk-only (`drive_cached_items`) folder hierarchy:
      //   fld_bulk_root (parent_id = '' -> root) -> fld_bulk_mid (parent_id = 'fld_bulk_root')
      // Plus a moved folder `fld_moved_root` that still has a STALE search row under `fld_old_parent`,
      // while `drive_cached_items` has `parent_id = ''` (Drive root). Bulk must take precedence!
      await harness.cacheStore.withDatabase(async (db) => {
        await upsertDriveBulkItemsTx(
          db,
          [
            {
              id: 'fld_bulk_root',
              kind: 'folder',
              name: 'BulkRoot',
              path: 'BulkRoot',
              size_bytes: 0,
              starred: false,
              hidden: false,
              modified_at: '2026-12-23T09:00:00.000Z',
            },
            {
              id: 'fld_bulk_mid',
              kind: 'folder',
              name: 'BulkMid',
              path: 'BulkRoot/BulkMid',
              parent_id: 'fld_bulk_root',
              size_bytes: 0,
              starred: false,
              hidden: false,
              modified_at: '2026-12-23T09:00:00.000Z',
            },
            {
              id: 'fld_moved_root',
              kind: 'folder',
              name: 'MovedToRoot',
              path: 'MovedToRoot',
              size_bytes: 0,
              starred: false,
              hidden: false,
              modified_at: '2026-12-23T09:00:00.000Z',
            },
          ],
          { now: '2026-12-23T09:00:00.000Z' },
        );
      });

      // Seed search-only link `fld_search_leaf` under bulk-only `fld_bulk_mid` (spanning BOTH tables),
      // plus stale search parent for `fld_moved_root` -> `fld_old_parent` (must be overridden by bulk '').
      await harness.cacheStore.withTransaction(async (tx) => {
        await upsertDriveSearchItemsTx(tx, [
          {
            id: 'fld_search_leaf',
            parent_id: 'fld_bulk_mid',
            kind: 'folder',
            name: 'SearchLeaf',
            path: 'BulkRoot/BulkMid/SearchLeaf',
            size_bytes: 0,
            starred: false,
            hidden: false,
            modified_at: '2026-12-23T09:00:00.000Z',
          },
          {
            id: 'fld_moved_root',
            parent_id: 'fld_old_parent',
            kind: 'folder',
            name: 'MovedToRoot',
            path: 'OldParent/MovedToRoot',
            size_bytes: 0,
            starred: false,
            hidden: false,
            modified_at: '2026-12-23T09:00:00.000Z',
          },
        ]);
      });

      // Queue an ancestor folder rename on `fld_bulk_root`.
      const ancestorRename = await enqueueDriveItemRename(
        harness.engine,
        {
          itemId: 'fld_bulk_root',
          kind: 'folder',
          name: 'BulkRootRenamed',
          previousName: 'BulkRoot',
          parentId: null,
          expectedWriteEtag: '"v1:bulk-root"',
          driveStore: harness.driveStore,
        },
        harness.durableStore,
        harness.driveStagingStore,
      );

      // Every enqueueDrive* helper operating inside `fld_search_leaf` (which traverses
      // search -> bulk -> bulk root) must discover `ancestorRename.id` via `driveStore`!
      const folderCreate = await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'DeepChildFolder',
          parentId: 'fld_search_leaf',
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );
      expect(folderCreate.record.dependsOnIds).toContain(ancestorRename.id);

      const fileCreate = await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'deep.txt',
          parentId: 'fld_search_leaf',
          textContent: 'hello',
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );
      expect(fileCreate.record.dependsOnIds).toContain(ancestorRename.id);

      const fileEdit = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_deep_edit',
          name: 'edit.txt',
          parentId: 'fld_search_leaf',
          textContent: 'updated',
          baseWriteEtag: '"v1:edit"',
        },
        harness.driveStagingStore,
        harness.driveStore,
      );
      expect(fileEdit.dependsOnIds).toContain(ancestorRename.id);

      const itemRename = await enqueueDriveItemRename(
        harness.engine,
        {
          itemId: 'itm_deep_rename',
          kind: 'file',
          name: 'after.txt',
          previousName: 'before.txt',
          parentId: 'fld_search_leaf',
          expectedWriteEtag: '"v1:ren"',
        },
        harness.durableStore,
        harness.driveStagingStore,
        harness.driveStore,
      );
      expect(itemRename.dependsOnIds).toContain(ancestorRename.id);

      const itemMove = await enqueueDriveItemMove(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_deep_move',
          kind: 'file',
          name: 'moved.txt',
          sourceParentId: null,
          destinationId: 'fld_search_leaf',
          expectedWriteEtag: '"v1:mov"',
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );
      expect(itemMove.dependsOnIds).toContain(ancestorRename.id);

      // Enqueue an edit inside `fld_moved_root` (bulk says root '', search stale says `fld_old_parent`).
      const movedRootEdit = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_under_moved_root',
          name: 'moved-root-note.txt',
          parentId: 'fld_moved_root',
          textContent: 'safe at root',
          baseWriteEtag: '"v1:mr"',
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );

      // Trashing `fld_old_parent` must NOT depend on `movedRootEdit` (bulk '' root overrides stale search link),
      // while trashing `fld_bulk_root` MUST depend on `fileEdit` across both tables!
      const trashOldParent = await enqueueDriveItemTrash(
        harness.engine,
        {
          itemId: 'fld_old_parent',
          name: 'OldParent',
          kind: 'folder',
          driveStore: harness.driveStore,
        },
        harness.durableStore,
        harness.driveStagingStore,
      );
      expect(trashOldParent.dependsOnIds ?? []).not.toContain(movedRootEdit.id);

      const trashBulkRoot = await enqueueDriveItemTrash(
        harness.engine,
        {
          itemId: 'fld_bulk_root',
          name: 'BulkRoot',
          kind: 'folder',
          driveStore: harness.driveStore,
        },
        harness.durableStore,
        harness.driveStagingStore,
      );
      expect(trashBulkRoot.dependsOnIds).toContain(fileEdit.id);

      // Direct `discoverCausalDriveDependencies` with `driveStore` also works identically.
      const directDeps = await discoverCausalDriveDependencies(
        harness.durableStore,
        {
          action: DRIVE_PENDING_ACTIONS.ITEM_TRASH,
          entityId: 'fld_bulk_root',
          kind: 'folder',
        },
        harness.driveStagingStore,
        undefined,
        harness.driveStore,
      );
      expect(directDeps).toContain(fileEdit.id);
      expect(harness.readParentMapCalls.length).toBeGreaterThan(0);

      // Replay-time safety net on `fld_old_parent` Trash must recognize `fld_moved_root` as a
      // known root (normalized from bulk `''` -> `null`) and issue ZERO `GET /api/v1/drive/items/fld_moved_root`!
      // Discard the other rows so only `movedRootEdit` (held by 409) and `trashOldParent` remain.
      for (const id of [
        trashBulkRoot.id,
        itemMove.id,
        itemRename.id,
        fileEdit.id,
        fileCreate.record.id,
        folderCreate.record.id,
        ancestorRename.id,
      ]) {
        await harness.engine.discardItem(id);
      }

      const getPaths: string[] = [];
      let trashedOldParent = false;
      harness.setFetchHandler((req) => {
        if (req.method === 'GET' && req.pathname.startsWith('/api/v1/drive/items/')) {
          getPaths.push(req.pathname);
          return json({ id: 'unexpected', kind: 'folder', parent_id: null });
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          return json({ code: 'storage_job_conflict', detail: 'Busy' }, 409);
        }
        if (req.pathname === '/api/v1/drive/trash/impact' && req.method === 'POST') {
          return json({ active_share_count: 0, affected_item_count: 0 });
        }
        if (req.pathname === '/api/v1/drive/trash' && req.method === 'POST') {
          trashedOldParent = true;
          return new Response(null, { status: 204 });
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      await harness.engine.start();
      await harness.engine.flush();
      expect(trashedOldParent).toBe(true);
      // `fld_moved_root` was normalized from bulk `''` -> `null` into `knownRoots`, so
      // Trash's replay-time ancestor walk stopped immediately without fetching any folder!
      expect(getPaths.filter((p) => p.startsWith('/api/v1/drive/items/fld_'))).toEqual([]);
    } finally {
      await harness.cleanup();
    }
  });

  it('resolves missing-parent fallback through driveStore.readParentId() for bulk-only parent chains and normalized bulk root ("")', async () => {
    const harness = await createDriveQueueHarness();
    try {
      await harness.engine.stop();

      // Seed ONLY `drive_cached_items` (zero `drive_search_items` rows):
      //   fld_gp_survives (parent_id = '') -> fld_deleted_bulk (parent_id = 'fld_gp_survives')
      //   fld_deleted_at_root (parent_id = '')
      await harness.cacheStore.withDatabase(async (db) => {
        await upsertDriveBulkItemsTx(
          db,
          [
            {
              id: 'fld_gp_survives',
              kind: 'folder',
              name: 'Grandparent',
              path: 'Grandparent',
              size_bytes: 0,
              starred: false,
              hidden: false,
              modified_at: '2026-12-23T09:00:00.000Z',
            },
            {
              id: 'fld_deleted_bulk',
              kind: 'folder',
              name: 'DeletedParent',
              path: 'Grandparent/DeletedParent',
              parent_id: 'fld_gp_survives',
              size_bytes: 0,
              starred: false,
              hidden: false,
              modified_at: '2026-12-23T09:00:00.000Z',
            },
            {
              id: 'fld_deleted_at_root',
              kind: 'folder',
              name: 'DeletedRootChild',
              path: 'DeletedRootChild',
              size_bytes: 0,
              starred: false,
              hidden: false,
              modified_at: '2026-12-23T09:00:00.000Z',
            },
          ],
          { now: '2026-12-23T09:00:00.000Z' },
        );
      });

      const uploadedParentsByName = new Map<string, (string | null)[]>();

      harness.setFetchHandler((req) => {
        if (req.method === 'GET' && req.pathname === '/api/v1/drive/items/fld_deleted_bulk') {
          return json({ code: 'not_found' }, 404);
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/drive/items/fld_gp_survives') {
          return json({
            id: 'fld_gp_survives',
            kind: 'folder',
            name: 'Grandparent',
            parent_id: null,
          });
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/drive/items/fld_deleted_at_root') {
          return json({ code: 'not_found' }, 404);
        }
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/items/upload') {
          const parentParam = req.searchParams.get('parent_id');
          const name = req.searchParams.get('name') ?? 'file.txt';
          const list = uploadedParentsByName.get(name) ?? [];
          list.push(parentParam);
          uploadedParentsByName.set(name, list);
          if (parentParam === 'fld_deleted_bulk' || parentParam === 'fld_deleted_at_root') {
            return json({ code: 'not_found', detail: 'Parent folder not found' }, 404);
          }
          return json(
            {
              id: `srv_${name}`,
              kind: 'file',
              name,
              parent_id: parentParam,
              path: name,
              size_bytes: 5,
              write_etag: '"v1:created"',
              starred: false,
              hidden: false,
              modified_at: '2026-12-23T10:00:00.000Z',
            },
            201,
          );
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'RecoveredToGrandparent.txt',
          parentId: 'fld_deleted_bulk',
          textContent: 'hello',
          conflictCopy: {
            baseName: 'RecoveredToGrandparent.txt',
            deviceName: 'Pixel 9',
            dateIso: '2026-12-23',
            attempt: 0,
          },
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );
      await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'RecoveredToRoot.txt',
          parentId: 'fld_deleted_at_root',
          textContent: 'world',
          conflictCopy: {
            baseName: 'RecoveredToRoot.txt',
            deviceName: 'Pixel 9',
            dateIso: '2026-12-23',
            attempt: 0,
          },
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );

      await harness.engine.start();
      const snap = await harness.engine.flush();
      expect(snap.counts.total).toBe(0);
      expect(harness.readParentIdCalls).toContain('fld_deleted_bulk');
      expect(harness.readParentIdCalls).toContain('fld_deleted_at_root');
      expect(uploadedParentsByName.get('RecoveredToGrandparent.txt')).toEqual([
        'fld_deleted_bulk',
        'fld_gp_survives',
      ]);
      expect(uploadedParentsByName.get('RecoveredToRoot.txt')).toEqual([
        'fld_deleted_at_root',
        null,
      ]);
    } finally {
      await harness.cleanup();
    }
  });
});

describe('Drive normalized replay cache projections onto stores.drive (#1744)', () => {
  it('projects simple folder create (201 full DriveItem) into bulk + FTS5 after pre-dispatch capture, and refetches existing-link { id } and 409 adopt without root misplacement', async () => {
    const harness = await createDriveQueueHarness();
    try {
      await harness.engine.stop();

      const fullSimpleFolder = {
        id: 'srv_fld_simple',
        kind: 'folder' as const,
        name: 'Quarterly',
        path: '/Work/Quarterly',
        parent_id: 'fld_work',
        size_bytes: 0,
        starred: true,
        hidden: false,
        tags: ['finance'],
        modified_at: '2026-12-23T10:05:00.000Z',
      };
      const fullExistingLinkFolder = {
        id: 'srv_fld_existing_link',
        kind: 'folder' as const,
        name: 'AlreadyLinked',
        path: '/Work/AlreadyLinked',
        parent_id: 'fld_work',
        size_bytes: 0,
        starred: false,
        hidden: false,
        modified_at: '2026-12-23T10:06:00.000Z',
      };
      const fullAdoptedFolder = {
        id: 'srv_fld_adopted',
        kind: 'folder' as const,
        name: 'AdoptedSub',
        path: '/Work/AdoptedSub',
        parent_id: 'fld_work',
        size_bytes: 0,
        starred: true,
        hidden: false,
        tags: ['team'],
        modified_at: '2026-12-23T10:07:00.000Z',
      };

      const refetchQueries: string[] = [];
      harness.setFetchHandler((req) => {
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/items/folders') {
          const body = req.body as { name?: string };
          if (body?.name === 'Quarterly') {
            return json(fullSimpleFolder, 201);
          }
          if (body?.name === 'AdoptedSub') {
            return json({ code: 'already_exists', detail: 'Folder exists' }, 409);
          }
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/drive/items') {
          // findRemoteItemByNameInParent during 409 adopt
          return json({
            items: [
              {
                id: 'srv_fld_adopted',
                kind: 'folder',
                name: 'AdoptedSub',
                parent_id: 'fld_work',
                path: '/Work/AdoptedSub',
              },
            ],
            has_more: false,
          });
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/drive/items/srv_fld_existing_link') {
          refetchQueries.push(`${req.pathname}?${req.searchParams.toString()}`);
          return json(fullExistingLinkFolder, 200);
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/drive/items/srv_fld_adopted') {
          refetchQueries.push(`${req.pathname}?${req.searchParams.toString()}`);
          return json(fullAdoptedFolder, 200);
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      // Row 1: Simple folder create (201 full snake_case DriveItem)
      await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'Quarterly',
          parentId: 'fld_work',
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );

      // Row 2: Folder create whose staging link already has serverId
      const existingQueued = await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'AlreadyLinked',
          parentId: 'fld_work',
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );
      await harness.driveStagingStore.upsertLink({
        localId: existingQueued.localFolderId,
        serverId: 'srv_fld_existing_link',
        kind: 'folder',
        parentId: 'fld_work',
        name: 'AlreadyLinked',
      });

      // Row 3: Folder create 409 adopt (wasDispatched/reuseExisting -> partial camelCase RemoteDriveItemInfo)
      const adoptQueued = await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'AdoptedSub',
          parentId: 'fld_work',
          reuseExisting: true,
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );
      expect(adoptQueued.localFolderId).toBeTruthy();

      harness.eventTimeline.length = 0;
      await harness.engine.start();
      const snap = await harness.engine.flush();
      expect(snap.counts.total).toBe(0);

      // Capture must precede the first HTTP dispatch.
      const firstHttpIdx = harness.eventTimeline.findIndex((e) => e.startsWith('http:'));
      const firstFenceIdx = harness.eventTimeline.indexOf('captureFenceToken');
      const firstGenIdx = harness.eventTimeline.indexOf('captureGeneration');
      expect(firstFenceIdx).toBeGreaterThanOrEqual(0);
      expect(firstGenIdx).toBeGreaterThanOrEqual(0);
      expect(firstFenceIdx).toBeLessThan(firstHttpIdx);
      expect(firstGenIdx).toBeLessThan(firstHttpIdx);

      // Row 1 landed in BOTH drive_cached_items and drive_search_items without a refetch.
      expect(await harness.driveStore.readItem('srv_fld_simple')).toMatchObject({
        id: 'srv_fld_simple',
        parent_id: 'fld_work',
        path: '/Work/Quarterly',
        starred: true,
      });
      const bulkRows = await harness.cacheStore.withDatabase((db) =>
        db.getAll<{ item_id: string; parent_id: string; path: string }>(
          'SELECT item_id, parent_id, path FROM drive_cached_items ORDER BY item_id',
        ),
      );
      const searchRows = await harness.cacheStore.withDatabase((db) =>
        db.getAll<{ item_id: string; parent_id: string | null; path: string }>(
          'SELECT item_id, parent_id, path FROM drive_search_items ORDER BY item_id',
        ),
      );
      expect(bulkRows).toEqual([
        { item_id: 'srv_fld_adopted', parent_id: 'fld_work', path: '/Work/AdoptedSub' },
        { item_id: 'srv_fld_existing_link', parent_id: 'fld_work', path: '/Work/AlreadyLinked' },
        { item_id: 'srv_fld_simple', parent_id: 'fld_work', path: '/Work/Quarterly' },
      ]);
      expect(searchRows).toEqual([
        { item_id: 'srv_fld_adopted', parent_id: 'fld_work', path: '/Work/AdoptedSub' },
        { item_id: 'srv_fld_existing_link', parent_id: 'fld_work', path: '/Work/AlreadyLinked' },
        { item_id: 'srv_fld_simple', parent_id: 'fld_work', path: '/Work/Quarterly' },
      ]);

      // Rows 2 & 3 refetched with show_hidden=true (never projecting camelCase/partial object at root).
      expect(refetchQueries).toEqual(
        expect.arrayContaining([
          '/api/v1/drive/items/srv_fld_existing_link?show_hidden=true',
          '/api/v1/drive/items/srv_fld_adopted?show_hidden=true',
        ]),
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('projects simple file create/edit (201/200 full DriveItem) directly and refetches tus upload and 412 SHA-256 self-heal via fetchItem(showHidden: true)', async () => {
    const harness = await createDriveQueueHarness({
      maxSimpleUploadBytes: 16,
      tusChunkBytes: 8,
    });
    try {
      await harness.engine.stop();

      const simpleCreateItem = {
        id: 'srv_file_simple_create',
        kind: 'file' as const,
        name: 'note.md',
        path: '/Docs/note.md',
        parent_id: 'fld_docs',
        mime_type: 'text/markdown',
        size_bytes: 5,
        write_etag: '"w-create-1"',
        starred: true,
        hidden: false,
        tags: ['draft'],
        modified_at: '2026-12-23T10:10:00.000Z',
      };
      const simpleEditItem = {
        ...simpleCreateItem,
        id: 'srv_file_simple_edit',
        name: 'edited.md',
        path: '/Docs/edited.md',
        write_etag: '"w-edit-2"',
        size_bytes: 7,
        modified_at: '2026-12-23T10:11:00.000Z',
      };
      const tusCreatedItem = {
        id: 'srv_file_tus_1',
        kind: 'file' as const,
        name: 'large.bin',
        path: '/Docs/large.bin',
        parent_id: 'fld_docs',
        mime_type: 'application/octet-stream',
        size_bytes: 24,
        write_etag: '"w-tus-1"',
        starred: false,
        hidden: true,
        modified_at: '2026-12-23T10:12:00.000Z',
      };
      const selfHealedBody = 'same-offline-edit';
      const selfHealedSha = sha256Hex(selfHealedBody);
      const selfHealedItem = {
        id: 'srv_file_self_heal',
        kind: 'file' as const,
        name: 'healed.txt',
        path: '/Docs/healed.txt',
        parent_id: 'fld_docs',
        mime_type: 'text/plain',
        size_bytes: selfHealedBody.length,
        write_etag: '"w-healed-2"',
        content_sha256: selfHealedSha,
        starred: true,
        hidden: false,
        modified_at: '2026-12-23T10:13:00.000Z',
      };

      const fetchedItemQueries: string[] = [];
      let tusOffset = 0;

      harness.setFetchHandler((req) => {
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/items/upload') {
          const name = req.searchParams.get('name');
          if (name === 'note.md') {
            return json(simpleCreateItem, 201, { ETag: '"w-create-1"' });
          }
          if (name === 'edited.md') {
            return json(simpleEditItem, 200, { ETag: '"w-edit-2"' });
          }
          if (name === 'healed.txt') {
            return json({ code: 'version_conflict', etag: '"w-healed-2"' }, 412);
          }
        }
        if (req.method === 'POST' && req.pathname === '/api/v1/uploads') {
          tusOffset = 0;
          return new Response(null, {
            status: 201,
            headers: {
              'Tus-Resumable': '1.0.0',
              Location: '/api/v1/uploads/up_tus_1',
            },
          });
        }
        if (req.method === 'PATCH' && req.pathname === '/api/v1/uploads/up_tus_1') {
          tusOffset += req.rawBody.byteLength;
          const finished = tusOffset >= 24;
          return new Response(null, {
            status: 204,
            headers: {
              'Tus-Resumable': '1.0.0',
              'Upload-Offset': String(tusOffset),
              ...(finished ? { 'X-Outpost-Item-Id': 'srv_file_tus_1', ETag: '"w-tus-1"' } : {}),
            },
          });
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/drive/items/srv_file_simple_edit') {
          return json({
            ...simpleEditItem,
            write_etag: '"w-edit-1"',
          });
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/drive/items/srv_file_tus_1') {
          fetchedItemQueries.push(`${req.pathname}?${req.searchParams.toString()}`);
          return json(tusCreatedItem, 200);
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/drive/items/srv_file_self_heal') {
          fetchedItemQueries.push(`${req.pathname}?${req.searchParams.toString()}`);
          return json(selfHealedItem, 200);
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      // 1. Simple file create (<= 16 bytes -> POST /upload -> 201 full DriveItem)
      await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'note.md',
          parentId: 'fld_docs',
          textContent: 'hello',
          mimeType: 'text/markdown',
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );

      // 2. Simple file edit (<= 16 bytes -> POST /upload?collision=replace -> 200 full DriveItem)
      await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'srv_file_simple_edit',
          name: 'edited.md',
          parentId: 'fld_docs',
          textContent: 'updated',
          mimeType: 'text/markdown',
          baseWriteEtag: '"w-edit-1"',
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );

      // 3. Tus file create (> 16 bytes -> POST/PATCH /api/v1/uploads -> { id, write_etag } -> refetch)
      await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'large.bin',
          parentId: 'fld_docs',
          textContent: '0123456789abcdef01234567',
          mimeType: 'application/octet-stream',
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );

      // 4. File edit 412 self-heal (identical content_sha256 -> RemoteDriveItemInfo -> refetch)
      await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'srv_file_self_heal',
          name: 'healed.txt',
          parentId: 'fld_docs',
          textContent: selfHealedBody,
          mimeType: 'text/plain',
          baseWriteEtag: '"w-healed-1"',
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );

      await harness.engine.start();
      const snap = await harness.engine.flush();
      expect(snap.counts.total).toBe(0);

      // All 4 items landed in BOTH drive_cached_items and drive_search_items with full metadata.
      for (const expected of [simpleCreateItem, simpleEditItem, tusCreatedItem, selfHealedItem]) {
        const cached = await harness.driveStore.readItem(expected.id);
        expect(cached).toMatchObject({
          id: expected.id,
          parent_id: 'fld_docs',
          path: expected.path,
          write_etag: expected.write_etag,
          mime_type: expected.mime_type,
          starred: expected.starred,
          hidden: expected.hidden,
        });
      }

      const bulkIds = await harness.cacheStore.withDatabase((db) =>
        db.getAll<{ item_id: string }>('SELECT item_id FROM drive_cached_items ORDER BY item_id'),
      );
      const searchIds = await harness.cacheStore.withDatabase((db) =>
        db.getAll<{ item_id: string }>('SELECT item_id FROM drive_search_items ORDER BY item_id'),
      );
      expect(bulkIds.map((r) => r.item_id)).toEqual([
        'srv_file_self_heal',
        'srv_file_simple_create',
        'srv_file_simple_edit',
        'srv_file_tus_1',
      ]);
      expect(searchIds.map((r) => r.item_id)).toEqual([
        'srv_file_self_heal',
        'srv_file_simple_create',
        'srv_file_simple_edit',
        'srv_file_tus_1',
      ]);

      // Simple file create never issued a GET refetch; tus & self-heal refetched with show_hidden=true.
      expect(
        harness.requests.some(
          (r) => r.method === 'GET' && r.pathname === '/api/v1/drive/items/srv_file_simple_create',
        ),
      ).toBe(false);
      expect(fetchedItemQueries).toEqual(
        expect.arrayContaining([
          '/api/v1/drive/items/srv_file_tus_1?show_hidden=true',
          '/api/v1/drive/items/srv_file_self_heal?show_hidden=true',
        ]),
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('rewrites folder descendant & Note paths atomically on 200 rename/move and clears treeMeta.complete on 202 S3 job or non-extractable folder refetch', async () => {
    const harness = await createDriveQueueHarness();
    try {
      await harness.engine.stop();

      const now = '2026-12-23T09:00:00.000Z';
      // Seed complete tree with two folders + descendants + nested offline Note:
      //   /Projects/Alpha/readme.md (bulk + FTS5 + notes_offline_text)
      //   /Projects/Beta/spec.md (bulk + FTS5)
      //   /Archive (destination folder)
      const seedItems = [
        {
          id: 'fld_projects',
          kind: 'folder' as const,
          name: 'Projects',
          path: '/Projects',
          size_bytes: 0,
          starred: false,
          hidden: false,
          modified_at: now,
        },
        {
          id: 'fld_alpha',
          kind: 'folder' as const,
          name: 'Alpha',
          path: '/Projects/Alpha',
          parent_id: 'fld_projects',
          size_bytes: 0,
          starred: false,
          hidden: false,
          modified_at: now,
        },
        {
          id: 'fil_alpha_note',
          kind: 'file' as const,
          name: 'readme.md',
          path: '/Projects/Alpha/readme.md',
          parent_id: 'fld_alpha',
          mime_type: 'text/markdown',
          size_bytes: 42,
          starred: false,
          hidden: false,
          modified_at: now,
        },
        {
          id: 'fld_beta',
          kind: 'folder' as const,
          name: 'Beta',
          path: '/Projects/Beta',
          parent_id: 'fld_projects',
          size_bytes: 0,
          starred: false,
          hidden: false,
          modified_at: now,
        },
        {
          id: 'fil_beta_spec',
          kind: 'file' as const,
          name: 'spec.md',
          path: '/Projects/Beta/spec.md',
          parent_id: 'fld_beta',
          mime_type: 'text/markdown',
          size_bytes: 18,
          starred: false,
          hidden: false,
          modified_at: now,
        },
        {
          id: 'fld_archive',
          kind: 'folder' as const,
          name: 'Archive',
          path: '/Archive',
          size_bytes: 0,
          starred: false,
          hidden: false,
          modified_at: now,
        },
      ];
      await harness.driveStore.upsertCachedItems(seedItems, { now });
      await harness.cacheStore.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO notes_offline_text (
            note_id, title, name, path, rel_path, parent_id, note_folder_id,
            in_note_folder, pinned, tags_json, tags_text, headings_json,
            content, content_bytes, etag, modified_at, modified_ms, last_opened_ms, indexed_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, 1, 0, '[]', '', '[]', ?, ?, ?, ?, 1775988000000, 0, ?)`,
          [
            'fil_alpha_note',
            'Alpha Readme',
            'readme.md',
            '/Projects/Alpha/readme.md',
            'Projects/Alpha/readme.md',
            'fld_alpha',
            'Alpha notes body',
            16,
            '"n-1"',
            now,
            now,
          ],
        );
      });
      await harness.cacheStore.setValue(DRIVE_CACHED_TREE_META_KEY, {
        complete: true,
        strategy: 'recursive',
        syncedAt: now,
        itemCount: seedItems.length,
      });
      await harness.driveStore.markFolderListed('fld_beta', { now });

      // Part A: Synchronous 200 folder rename (Alpha -> AlphaRenamed) + 200 folder move (AlphaRenamed -> /Archive/AlphaRenamed)
      const alphaRenamed = {
        id: 'fld_alpha',
        kind: 'folder' as const,
        name: 'AlphaRenamed',
        path: '/Projects/AlphaRenamed',
        parent_id: 'fld_projects',
        size_bytes: 0,
        starred: false,
        hidden: false,
        modified_at: '2026-12-23T10:15:00.000Z',
      };
      const alphaMoved = {
        id: 'fld_alpha',
        kind: 'folder' as const,
        name: 'AlphaRenamed',
        path: '/Archive/AlphaRenamed',
        parent_id: 'fld_archive',
        size_bytes: 0,
        starred: false,
        hidden: false,
        modified_at: '2026-12-23T10:16:00.000Z',
      };

      harness.setFetchHandler((req) => {
        if (req.method === 'PATCH' && req.pathname === '/api/v1/drive/items/fld_alpha') {
          return json(alphaRenamed, 200);
        }
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/items/transfer') {
          return json({ items: [alphaMoved] }, 200);
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      await enqueueDriveItemRename(
        harness.engine,
        {
          itemId: 'fld_alpha',
          kind: 'folder',
          previousName: 'Alpha',
          name: 'AlphaRenamed',
          parentId: 'fld_projects',
          driveStore: harness.driveStore,
        },
        harness.durableStore,
        harness.driveStagingStore,
      );
      await enqueueDriveItemMove(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'fld_alpha',
          kind: 'folder',
          name: 'AlphaRenamed',
          sourceParentId: 'fld_projects',
          destinationId: 'fld_archive',
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );

      await harness.engine.start();
      expect((await harness.engine.flush()).counts.total).toBe(0);

      // Descendant paths rewritten atomically across bulk (path + item_json.path), FTS5, and Notes,
      // and treeMeta.complete remains true!
      const alphaNoteBulk = await harness.cacheStore.withDatabase((db) =>
        db.getFirst<{ path: string; item_json: string }>(
          'SELECT path, item_json FROM drive_cached_items WHERE item_id = ?',
          ['fil_alpha_note'],
        ),
      );
      const alphaNoteSearch = await harness.cacheStore.withDatabase((db) =>
        db.getFirst<{ path: string }>('SELECT path FROM drive_search_items WHERE item_id = ?', [
          'fil_alpha_note',
        ]),
      );
      const alphaNoteOffline = await harness.cacheStore.withDatabase((db) =>
        db.getFirst<{ path: string }>('SELECT path FROM notes_offline_text WHERE note_id = ?', [
          'fil_alpha_note',
        ]),
      );
      expect(alphaNoteBulk?.path).toBe('/Archive/AlphaRenamed/readme.md');
      expect((JSON.parse(alphaNoteBulk!.item_json) as { path: string }).path).toBe(
        '/Archive/AlphaRenamed/readme.md',
      );
      expect(alphaNoteSearch?.path).toBe('/Archive/AlphaRenamed/readme.md');
      expect(alphaNoteOffline?.path).toBe('/Archive/AlphaRenamed/readme.md');
      expect((await harness.driveStore.readTreeMeta())?.complete).toBe(true);

      // Part B: 202 S3 job folder rename (Beta -> BetaS3) -> refetch directive -> fetchItem + clear treeMeta.complete on path change
      const betaS3 = {
        id: 'fld_beta',
        kind: 'folder' as const,
        name: 'BetaS3',
        path: '/Projects/BetaS3',
        parent_id: 'fld_projects',
        size_bytes: 0,
        starred: false,
        hidden: false,
        modified_at: '2026-12-23T10:17:00.000Z',
      };
      harness.setFetchHandler((req) => {
        if (req.method === 'PATCH' && req.pathname === '/api/v1/drive/items/fld_beta') {
          return json({ job_id: 'job_rename_beta' }, 202);
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/jobs/job_rename_beta') {
          return json({ id: 'job_rename_beta', status: 'succeeded' }, 200);
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/drive/items/fld_beta') {
          return json(betaS3, 200);
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      await enqueueDriveItemRename(
        harness.engine,
        {
          itemId: 'fld_beta',
          kind: 'folder',
          previousName: 'Beta',
          name: 'BetaS3',
          parentId: 'fld_projects',
          driveStore: harness.driveStore,
        },
        harness.durableStore,
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.total).toBe(0);

      expect(await harness.driveStore.readItem('fld_beta')).toMatchObject({
        id: 'fld_beta',
        name: 'BetaS3',
        path: '/Projects/BetaS3',
      });
      // Because Beta's path changed via a 202 refetch (not projectReplayedItem), treeMeta.complete
      // and fld_beta's folder-listed marker must be cleared.
      expect((await harness.driveStore.readTreeMeta())?.complete).toBe(false);
      expect(await harness.cacheStore.getValue(driveCachedFolderListedKey('fld_beta'))).toBeNull();

      // Part C: Move returning 200 with non-extractable `{ items: [] }` falls back to refetch and clears treeMeta.complete
      await harness.cacheStore.setValue(DRIVE_CACHED_TREE_META_KEY, {
        complete: true,
        strategy: 'recursive',
        syncedAt: now,
        itemCount: seedItems.length,
      });
      const betaMoved = {
        ...betaS3,
        path: '/Archive/BetaS3',
        parent_id: 'fld_archive',
      };
      harness.setFetchHandler((req) => {
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/items/transfer') {
          return json({ items: [] }, 200);
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/drive/items/fld_beta') {
          return json(betaMoved, 200);
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });
      await enqueueDriveItemMove(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'fld_beta',
          kind: 'folder',
          name: 'BetaS3',
          sourceParentId: 'fld_projects',
          destinationId: 'fld_archive',
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(await harness.driveStore.readItem('fld_beta')).toMatchObject({
        id: 'fld_beta',
        parent_id: 'fld_archive',
        path: '/Archive/BetaS3',
      });
      expect((await harness.driveStore.readTreeMeta())?.complete).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it('evicts both local_drv_* and resolved serverId subtrees across bulk, FTS5, Notes, recents, and snapshots on Trash (204, 404 alreadyDeleted, 202 S3 job) while fencing drive and notes', async () => {
    const harness = await createDriveQueueHarness();
    try {
      await harness.engine.stop();

      const now = '2026-12-23T09:30:00.000Z';
      const localFolderId = 'local_drv_fld_offline_trash';
      const serverFolderId = 'srv_fld_offline_trash';
      const nestedFileId = 'srv_fil_nested_note';
      const survivorId = 'srv_fil_survivor';

      // Staging link maps offline local folder ID -> server folder ID.
      await harness.driveStagingStore.upsertLink({
        localId: localFolderId,
        serverId: serverFolderId,
        kind: 'folder',
        parentId: null,
        name: 'TempProject',
      });

      // Seed both local_drv_* and serverId rows + nested Note + survivor across all 5 stores!
      const folderItem = {
        id: serverFolderId,
        kind: 'folder' as const,
        name: 'TempProject',
        path: '/TempProject',
        size_bytes: 0,
        starred: true,
        hidden: false,
        modified_at: now,
      };
      const localOptimisticFolder = {
        ...folderItem,
        id: localFolderId,
      };
      const nestedNoteItem = {
        id: nestedFileId,
        kind: 'file' as const,
        name: 'draft.md',
        path: '/TempProject/draft.md',
        parent_id: serverFolderId,
        mime_type: 'text/markdown',
        size_bytes: 20,
        starred: true,
        hidden: false,
        modified_at: now,
      };
      const survivorItem = {
        id: survivorId,
        kind: 'file' as const,
        name: 'keep.pdf',
        path: '/keep.pdf',
        mime_type: 'application/pdf',
        size_bytes: 100,
        starred: true,
        hidden: false,
        modified_at: now,
      };

      await harness.driveStore.upsertCachedItems(
        [localOptimisticFolder, folderItem, nestedNoteItem, survivorItem],
        { now },
      );
      await harness.cacheStore.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO notes_offline_text (
            note_id, title, name, path, rel_path, parent_id, note_folder_id,
            in_note_folder, pinned, tags_json, tags_text, headings_json,
            content, content_bytes, etag, modified_at, modified_ms, last_opened_ms, indexed_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, 1, 0, '[]', '', '[]', ?, ?, ?, ?, 1775988000000, 0, ?)`,
          [
            nestedFileId,
            'Temp Draft',
            'draft.md',
            '/TempProject/draft.md',
            'TempProject/draft.md',
            serverFolderId,
            'secret temp draft',
            17,
            '"n-temp"',
            now,
            now,
          ],
        );
        for (const id of [localFolderId, serverFolderId, nestedFileId, survivorId]) {
          const pillar = id === nestedFileId ? 'notes' : 'drive';
          await tx.run(
            `INSERT INTO recent_opened_items (item_key, pillar, item_id, title, subtitle, opened_at)
             VALUES (?, ?, ?, ?, '', ?)`,
            [`${pillar}:${id}`, pillar, id, id, now],
          );
        }
      });
      await harness.cacheStore.withTransaction(async (tx) => {
        await writeCachedDriveViewSnapshotTx(tx, 'recent', false, {
          items: [folderItem, nestedNoteItem, survivorItem],
          hasMore: false,
        });
        await writeCachedDriveViewSnapshotTx(tx, 'starred', false, {
          items: [localOptimisticFolder, folderItem, nestedNoteItem, survivorItem],
          hasMore: false,
        });
      });

      const preTrashToken = harness.driveStore.captureFenceToken();

      // Trash queued against local_drv_fld_offline_trash returning 202 S3 job -> succeeded
      harness.setFetchHandler((req) => {
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/trash/impact') {
          return json({ active_share_count: 0, affected_item_count: 2 });
        }
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/trash') {
          return json({ job_id: 'job_trash_sub' }, 202);
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/jobs/job_trash_sub') {
          return json({ id: 'job_trash_sub', status: 'succeeded' }, 200);
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      await enqueueDriveItemTrash(
        harness.engine,
        {
          itemId: localFolderId,
          name: 'TempProject',
          kind: 'folder',
          driveStore: harness.driveStore,
        },
        harness.durableStore,
        harness.driveStagingStore,
      );

      await harness.engine.start();
      expect((await harness.engine.flush()).counts.total).toBe(0);

      // Verify bulk, FTS5, Notes, recents, and Recent/Starred snapshots ALL evicted the subtree + local ID while preserving survivor!
      const bulkIds = await harness.cacheStore.withDatabase((db) =>
        db.getAll<{ item_id: string }>('SELECT item_id FROM drive_cached_items ORDER BY item_id'),
      );
      const searchIds = await harness.cacheStore.withDatabase((db) =>
        db.getAll<{ item_id: string }>('SELECT item_id FROM drive_search_items ORDER BY item_id'),
      );
      const noteIds = await harness.cacheStore.withDatabase((db) =>
        db.getAll<{ note_id: string }>('SELECT note_id FROM notes_offline_text ORDER BY note_id'),
      );
      const recentIds = await harness.cacheStore.withDatabase((db) =>
        db.getAll<{ item_id: string }>('SELECT item_id FROM recent_opened_items ORDER BY item_id'),
      );
      const recentListing = await harness.driveStore.readListing({
        view: 'recent',
        folderId: null,
        sort: 'modified',
        order: 'desc',
        showHidden: false,
      });
      const starredListing = await harness.driveStore.readListing({
        view: 'starred',
        folderId: null,
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });

      expect(bulkIds.map((r) => r.item_id)).toEqual([survivorId]);
      expect(searchIds.map((r) => r.item_id)).toEqual([survivorId]);
      expect(noteIds).toEqual([]);
      expect(recentIds.map((r) => r.item_id)).toEqual([survivorId]);
      expect((recentListing.listing.items ?? []).map((i) => i.id)).toEqual([survivorId]);
      expect((starredListing.listing.items ?? []).map((i) => i.id)).toEqual([survivorId]);

      // Both 'drive' and 'notes' fences must block pre-trash writes for localId, serverId, and nested Note!
      expect(harness.storeCore.fences.isIdFenced('drive', localFolderId, preTrashToken)).toBe(true);
      expect(harness.storeCore.fences.isIdFenced('drive', serverFolderId, preTrashToken)).toBe(
        true,
      );
      expect(harness.storeCore.fences.isIdFenced('drive', nestedFileId, preTrashToken)).toBe(true);
      expect(harness.storeCore.fences.isIdFenced('notes', nestedFileId, preTrashToken)).toBe(true);

      // Also verify 404 alreadyDeleted Trash evicts cached rows cleanly.
      const alreadyDeletedItem = {
        id: 'srv_fil_already_gone',
        kind: 'file' as const,
        name: 'gone.txt',
        path: '/gone.txt',
        size_bytes: 4,
        starred: false,
        hidden: false,
        modified_at: now,
      };
      await harness.driveStore.upsertCachedItems([alreadyDeletedItem], { now });
      harness.setFetchHandler((req) => {
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/trash/impact') {
          return json({ active_share_count: 0, affected_item_count: 1 });
        }
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/trash') {
          return json({ code: 'not_found' }, 404);
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });
      await enqueueDriveItemTrash(
        harness.engine,
        {
          itemId: 'srv_fil_already_gone',
          name: 'gone.txt',
          kind: 'file',
          driveStore: harness.driveStore,
        },
        harness.durableStore,
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(await harness.driveStore.readItem('srv_fil_already_gone')).toBeNull();
    } finally {
      await harness.cleanup();
    }
  });

  it('clears treeMeta.complete via markTreeIncomplete when projection or refetch fails/skips, drops fenced replay writes, and respects cache rebuild generation', async () => {
    let failProjectMode: 'none' | 'disk_full' | 'throw' = 'none';
    const markIncompleteCalls: number[] = [];

    const harness = await createDriveQueueHarness({
      wrapDriveStore: (base) => ({
        ...base,
        projectReplayedItem: async (item, options) => {
          if (failProjectMode === 'disk_full') {
            return {
              ok: false,
              skipped: true,
              stoppedReason: 'disk_full',
              writtenCount: 0,
              fencedDroppedCount: 0,
              staleDroppedCount: 0,
              droppedByFence: false,
              pathPrefixRewritten: false,
              rewrittenBulkCount: 0,
              rewrittenSearchCount: 0,
              rewrittenNotesCount: 0,
              fallbackApplied: false,
            };
          }
          if (failProjectMode === 'throw') {
            throw new Error('simulated sqlite write error');
          }
          return base.projectReplayedItem(item, options);
        },
        markTreeIncomplete: async (options) => {
          markIncompleteCalls.push(Date.now());
          return base.markTreeIncomplete(options);
        },
      }),
    });

    try {
      const now = '2026-12-23T09:00:00.000Z';

      // Case 1: projectReplayedItem skips with disk_full -> onSuccessCache calls markTreeIncomplete
      await harness.cacheStore.setValue(DRIVE_CACHED_TREE_META_KEY, {
        complete: true,
        strategy: 'recursive',
        syncedAt: now,
        itemCount: 3,
      });
      failProjectMode = 'disk_full';
      harness.setFetchHandler((req) => {
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/items/folders') {
          return json(
            {
              id: 'srv_fld_diskfull',
              kind: 'folder',
              name: 'DiskFull',
              path: '/DiskFull',
              parent_id: null,
              size_bytes: 0,
              starred: false,
              hidden: false,
              modified_at: '2026-12-23T10:20:00.000Z',
            },
            201,
          );
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });
      await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        { name: 'DiskFull', parentId: null, driveStore: harness.driveStore },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(markIncompleteCalls.length).toBeGreaterThanOrEqual(1);
      expect((await harness.driveStore.readTreeMeta())?.complete).toBe(false);

      // Case 2: refetch fails with HTTP 500 -> onSuccessCache calls markTreeIncomplete
      await harness.cacheStore.setValue(DRIVE_CACHED_TREE_META_KEY, {
        complete: true,
        strategy: 'recursive',
        syncedAt: now,
        itemCount: 3,
      });
      failProjectMode = 'none';
      const prevCalls = markIncompleteCalls.length;
      harness.setFetchHandler((req) => {
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/items/folders') {
          // Partial response (missing path/hidden/starred/size_bytes) forces a refetch directive.
          return json({ id: 'srv_fld_partial_fail', kind: 'folder', name: 'PartialFail' }, 201);
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/drive/items/srv_fld_partial_fail') {
          return json({ detail: 'Server unavailable' }, 500);
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });
      await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        { name: 'PartialFail', parentId: null, driveStore: harness.driveStore },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(markIncompleteCalls.length).toBeGreaterThan(prevCalls);
      expect((await harness.driveStore.readTreeMeta())?.complete).toBe(false);
      // Partial payload must never have been written to cache!
      expect(await harness.driveStore.readItem('srv_fld_partial_fail')).toBeNull();

      // Case 3: Concurrent delete tombstone during HTTP dispatch fences pre-dispatch token -> no resurrection
      harness.setFetchHandler((req) => {
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/items/folders') {
          // Delete arrives AFTER execute captured fenceToken and BEFORE response returns.
          harness.storeCore.fences.fenceId('drive', 'srv_fld_fenced');
          return json(
            {
              id: 'srv_fld_fenced',
              kind: 'folder',
              name: 'Fenced',
              path: '/Fenced',
              parent_id: null,
              size_bytes: 0,
              starred: false,
              hidden: false,
              modified_at: '2026-12-23T10:21:00.000Z',
            },
            201,
          );
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });
      await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        { name: 'Fenced', parentId: null, driveStore: harness.driveStore },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(await harness.driveStore.readItem('srv_fld_fenced')).toBeNull();

      // Case 4: Cache rebuild during HTTP dispatch advances generation -> replay write skips cleanly
      // without corrupting the fresh generation's treeMeta.complete!
      let rebuilt = false;
      harness.setFetchHandler(async (req) => {
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/items/folders') {
          if (!rebuilt) {
            rebuilt = true;
            await harness.cacheStore.rebuild();
            await harness.cacheStore.setValue(DRIVE_CACHED_TREE_META_KEY, {
              complete: true,
              strategy: 'recursive',
              syncedAt: '2026-12-23T10:25:00.000Z',
              itemCount: 1,
            });
          }
          return json(
            {
              id: 'srv_fld_stale_gen',
              kind: 'folder',
              name: 'StaleGen',
              path: '/StaleGen',
              parent_id: null,
              size_bytes: 0,
              starred: false,
              hidden: false,
              modified_at: '2026-12-23T10:22:00.000Z',
            },
            201,
          );
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });
      await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        { name: 'StaleGen', parentId: null, driveStore: harness.driveStore },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(await harness.driveStore.readItem('srv_fld_stale_gen')).toBeNull();
      expect((await harness.driveStore.readTreeMeta())?.complete).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it('calls markTreeIncomplete when evictSubtree fails and handles rename/move job-missing recovery RemoteDriveItemInfo via refetch', async () => {
    let failEvict = false;
    const markIncompleteCalls: number[] = [];
    const harness = await createDriveQueueHarness({
      wrapDriveStore: (base) => ({
        ...base,
        evictSubtree: async (ids, options) => {
          if (failEvict) {
            return {
              ok: false,
              skipped: true,
              stoppedReason: 'disk_full',
              bulkDeleted: 0,
              searchDeleted: 0,
              notesDeleted: 0,
              recentItemsRemoved: 0,
              snapshotsUpdated: 0,
              affectedDriveIds: [],
              affectedNoteIds: [],
              deletedFolderPaths: [],
            };
          }
          return base.evictSubtree(ids, options);
        },
        markTreeIncomplete: async (options) => {
          markIncompleteCalls.push(Date.now());
          return base.markTreeIncomplete(options);
        },
      }),
    });

    try {
      const now = '2026-12-23T09:00:00.000Z';
      await harness.driveStore.upsertCachedItems(
        [
          {
            id: 'fld_recover',
            kind: 'folder',
            name: 'OldName',
            path: '/OldName',
            size_bytes: 0,
            starred: false,
            hidden: false,
            modified_at: now,
          },
        ],
        { now },
      );
      await harness.cacheStore.setValue(DRIVE_CACHED_TREE_META_KEY, {
        complete: true,
        strategy: 'recursive',
        syncedAt: now,
        itemCount: 1,
      });

      // Rename job missing 3 times -> onJobMissingReconcile finds remote applied (RemoteDriveItemInfo)
      // -> emits refetch -> fetchItem updates folder row AND clears treeMeta.complete on path change.
      const recoveredFolder = {
        id: 'fld_recover',
        kind: 'folder' as const,
        name: 'NewName',
        path: '/NewName',
        parent_id: null,
        size_bytes: 0,
        starred: false,
        hidden: false,
        modified_at: '2026-12-23T10:30:00.000Z',
      };
      harness.setFetchHandler((req) => {
        if (req.method === 'PATCH' && req.pathname === '/api/v1/drive/items/fld_recover') {
          return json({ job_id: 'job_missing_1' }, 202);
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/jobs/job_missing_1') {
          return json({ code: 'not_found' }, 404);
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/drive/items/fld_recover') {
          return json(recoveredFolder, 200);
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      await enqueueDriveItemRename(
        harness.engine,
        {
          itemId: 'fld_recover',
          kind: 'folder',
          previousName: 'OldName',
          name: 'NewName',
          parentId: null,
          driveStore: harness.driveStore,
        },
        harness.durableStore,
        harness.driveStagingStore,
      );

      // 3 polls for missing job (retry 1, retry 2, reconcile on 3rd 404)
      for (let i = 0; i < 4; i += 1) {
        const snap = await harness.engine.flush({ ignoreBackoff: true });
        if (snap.counts.total === 0) break;
      }
      expect(harness.engine.getSnapshot().counts.total).toBe(0);
      expect(await harness.driveStore.readItem('fld_recover')).toMatchObject({
        id: 'fld_recover',
        name: 'NewName',
        path: '/NewName',
      });
      expect((await harness.driveStore.readTreeMeta())?.complete).toBe(false);

      // Trash evictSubtree disk_full skip -> calls markTreeIncomplete
      await harness.cacheStore.setValue(DRIVE_CACHED_TREE_META_KEY, {
        complete: true,
        strategy: 'recursive',
        syncedAt: now,
        itemCount: 1,
      });
      const prevCalls = markIncompleteCalls.length;
      failEvict = true;
      harness.setFetchHandler((req) => {
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/trash/impact') {
          return json({ active_share_count: 0, affected_item_count: 1 });
        }
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/trash') {
          return new Response(null, { status: 204 });
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });
      await enqueueDriveItemTrash(
        harness.engine,
        {
          itemId: 'fld_recover',
          name: 'NewName',
          kind: 'folder',
          driveStore: harness.driveStore,
        },
        harness.durableStore,
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(markIncompleteCalls.length).toBeGreaterThan(prevCalls);
      expect((await harness.driveStore.readTreeMeta())?.complete).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it('clears treeMeta.complete when a 202 folder rename refetch races with a concurrent listing updating the folder row at newPath (F1)', async () => {
    const harness = await createDriveQueueHarness();
    try {
      await harness.engine.stop();
      const now = '2026-12-23T09:00:00.000Z';

      await harness.driveStore.upsertCachedItems(
        [
          {
            id: 'fld_work',
            kind: 'folder',
            name: 'Work',
            path: '/Work',
            size_bytes: 0,
            starred: false,
            hidden: false,
            modified_at: now,
          },
          {
            id: 'fld_race',
            kind: 'folder',
            name: 'RaceOld',
            path: '/Work/RaceOld',
            parent_id: 'fld_work',
            size_bytes: 0,
            starred: false,
            hidden: false,
            modified_at: now,
          },
          {
            id: 'fil_race_child',
            kind: 'file',
            name: 'child.txt',
            path: '/Work/RaceOld/child.txt',
            parent_id: 'fld_race',
            size_bytes: 12,
            starred: false,
            hidden: false,
            modified_at: now,
          },
        ],
        { now },
      );
      await harness.cacheStore.setValue(DRIVE_CACHED_TREE_META_KEY, {
        complete: true,
        strategy: 'recursive',
        syncedAt: now,
        itemCount: 3,
      });
      await harness.driveStore.markFolderListed('fld_race', { now });
      await harness.driveStore.markFolderListed('fld_work', { now });

      const renamedFolder = {
        id: 'fld_race',
        kind: 'folder' as const,
        name: 'RaceNew',
        path: '/Work/RaceNew',
        parent_id: 'fld_work',
        size_bytes: 0,
        starred: false,
        hidden: false,
        modified_at: '2026-12-23T10:35:00.000Z',
      };

      let concurrentListingApplied = false;
      harness.setFetchHandler(async (req) => {
        if (req.method === 'PATCH' && req.pathname === '/api/v1/drive/items/fld_race') {
          return json({ job_id: 'job_race_1' }, 202);
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/jobs/job_race_1') {
          if (!concurrentListingApplied) {
            concurrentListingApplied = true;
            // Concurrent listing with a NEWER token writes ONLY the folder row at newPath,
            // leaving `fil_race_child` at stale `/Work/RaceOld/child.txt`.
            await harness.driveStore.upsertCachedItems([renamedFolder], {
              now: '2026-12-23T10:35:01.000Z',
            });
          }
          return json({ id: 'job_race_1', status: 'succeeded' }, 200);
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/drive/items/fld_race') {
          return json(renamedFolder, 200);
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      await enqueueDriveItemRename(
        harness.engine,
        {
          itemId: 'fld_race',
          kind: 'folder',
          previousName: 'RaceOld',
          name: 'RaceNew',
          parentId: 'fld_work',
          driveStore: harness.driveStore,
        },
        harness.durableStore,
        harness.driveStagingStore,
      );

      await harness.engine.start();
      expect((await harness.engine.flush()).counts.total).toBe(0);

      // Even though prevCached.path === fetched.data.path and fetchItem was stale-dropped,
      // treeMeta.complete and affected folder-listed markers MUST be cleared!
      expect((await harness.driveStore.readTreeMeta())?.complete).toBe(false);
      expect(await harness.driveStore.isFolderListed('fld_race')).toBe(false);
      expect(await harness.driveStore.isFolderListed('fld_work')).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it('clears affected destination/parent folder-listed markers on failed file move and new folder create without falsely clearing root or unrelated folders (F2)', async () => {
    let failProject = false;
    const harness = await createDriveQueueHarness({
      wrapDriveStore: (base) => ({
        ...base,
        projectReplayedItem: async (item, options) => {
          if (failProject) {
            return {
              ok: false,
              skipped: true,
              stoppedReason: 'disk_full',
              writtenCount: 0,
              fencedDroppedCount: 0,
              staleDroppedCount: 0,
              droppedByFence: false,
              pathPrefixRewritten: false,
              rewrittenBulkCount: 0,
              rewrittenSearchCount: 0,
              rewrittenNotesCount: 0,
              fallbackApplied: false,
            };
          }
          return base.projectReplayedItem(item, options);
        },
      }),
    });

    try {
      await harness.engine.stop();
      const now = '2026-12-23T09:00:00.000Z';

      await harness.driveStore.upsertCachedItems(
        [
          {
            id: 'fld_empty_dest',
            kind: 'folder',
            name: 'EmptyDest',
            path: '/EmptyDest',
            size_bytes: 0,
            starred: false,
            hidden: false,
            modified_at: now,
          },
          {
            id: 'fld_source',
            kind: 'folder',
            name: 'Source',
            path: '/Source',
            size_bytes: 0,
            starred: false,
            hidden: false,
            modified_at: now,
          },
          {
            id: 'fld_unrelated',
            kind: 'folder',
            name: 'Unrelated',
            path: '/Unrelated',
            size_bytes: 0,
            starred: false,
            hidden: false,
            modified_at: now,
          },
          {
            id: 'fil_to_move',
            kind: 'file',
            name: 'report.pdf',
            path: '/Source/report.pdf',
            parent_id: 'fld_source',
            size_bytes: 10,
            starred: false,
            hidden: false,
            modified_at: now,
          },
        ],
        { now },
      );

      // Mark root, EmptyDest, Source, and Unrelated as listed. EmptyDest initially reads as
      // cached empty (`hasCachedData: true, items: []`).
      await harness.driveStore.markFolderListed(null, { now });
      await harness.driveStore.markFolderListed('fld_empty_dest', { now });
      await harness.driveStore.markFolderListed('fld_source', { now });
      await harness.driveStore.markFolderListed('fld_unrelated', { now });

      const beforeMove = await harness.driveStore.readListing({
        view: 'folder',
        folderId: 'fld_empty_dest',
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect(beforeMove.hasCachedData).toBe(true);
      expect(beforeMove.listing.items ?? []).toEqual([]);

      // Case A: File move into fld_empty_dest fails projection (`disk_full`).
      failProject = true;
      harness.setFetchHandler((req) => {
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/items/transfer') {
          return json(
            {
              items: [
                {
                  id: 'fil_to_move',
                  kind: 'file',
                  name: 'report.pdf',
                  path: '/EmptyDest/report.pdf',
                  parent_id: 'fld_empty_dest',
                  size_bytes: 10,
                  starred: false,
                  hidden: false,
                  modified_at: '2026-12-23T10:40:00.000Z',
                },
              ],
            },
            200,
          );
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      await enqueueDriveItemMove(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'fil_to_move',
          kind: 'file',
          name: 'report.pdf',
          sourceParentId: 'fld_source',
          destinationId: 'fld_empty_dest',
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );

      await harness.engine.start();
      expect((await harness.engine.flush()).counts.total).toBe(0);

      // Both destination and source folder-listed markers cleared so EmptyDest no longer falsely
      // reads as empty (`hasCachedData: false`), while root and Unrelated remain listed!
      const afterMove = await harness.driveStore.readListing({
        view: 'folder',
        folderId: 'fld_empty_dest',
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect(afterMove.hasCachedData).toBe(false);
      expect(await harness.driveStore.isFolderListed('fld_empty_dest')).toBe(false);
      expect(await harness.driveStore.isFolderListed('fld_source')).toBe(false);
      expect(await harness.driveStore.isFolderListed('fld_unrelated')).toBe(true);
      expect(await harness.driveStore.isFolderListed(null)).toBe(true);

      // Case B: New folder create inside fld_empty_dest returns partial payload whose refetch fails
      // with HTTP 500 -> clears fld_empty_dest marker (NOT root null!).
      failProject = false;
      await harness.driveStore.markFolderListed('fld_empty_dest', { now });
      harness.setFetchHandler((req) => {
        if (req.method === 'POST' && req.pathname === '/api/v1/drive/items/folders') {
          return json({ id: 'srv_new_sub', kind: 'folder', name: 'NewSub' }, 201);
        }
        if (req.method === 'GET' && req.pathname === '/api/v1/drive/items/srv_new_sub') {
          return json({ detail: 'Temporary error' }, 500);
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'NewSub',
          parentId: 'fld_empty_dest',
          driveStore: harness.driveStore,
        },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.total).toBe(0);

      const afterFolderCreateFail = await harness.driveStore.readListing({
        view: 'folder',
        folderId: 'fld_empty_dest',
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect(afterFolderCreateFail.hasCachedData).toBe(false);
      expect(await harness.driveStore.isFolderListed('fld_empty_dest')).toBe(false);
      expect(await harness.driveStore.isFolderListed(null)).toBe(true);
      expect(await harness.driveStore.isFolderListed('fld_unrelated')).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it.each([
    'folder.create',
    'file.create',
    'file.edit',
    'item.rename',
    'item.move',
    'item.trash',
  ] as const)(
    'captures fenceToken and expectedGeneration strictly before the first HTTP request for %s (F3)',
    async (ruleKind) => {
      const harness = await createDriveQueueHarness();
      try {
        await harness.engine.stop();

        harness.setFetchHandler((req) => {
          if (req.method === 'POST' && req.pathname === '/api/v1/drive/items/folders') {
            return json(
              {
                id: 'srv_ord_fld',
                kind: 'folder',
                name: 'OrderFld',
                path: '/OrderFld',
                size_bytes: 0,
                starred: false,
                hidden: false,
                modified_at: '2026-12-23T10:50:00.000Z',
              },
              201,
            );
          }
          if (req.method === 'POST' && req.pathname === '/api/v1/drive/items/upload') {
            return json(
              {
                id: 'srv_ord_file',
                kind: 'file',
                name: 'order.txt',
                path: '/order.txt',
                size_bytes: 5,
                write_etag: '"w-ord-2"',
                starred: false,
                hidden: false,
                modified_at: '2026-12-23T10:50:00.000Z',
              },
              201,
            );
          }
          if (req.method === 'GET' && req.pathname === '/api/v1/drive/items/srv_ord_file') {
            return json({
              id: 'srv_ord_file',
              kind: 'file',
              name: 'order.txt',
              path: '/order.txt',
              size_bytes: 5,
              write_etag: '"w-ord-1"',
              starred: false,
              hidden: false,
              modified_at: '2026-12-23T10:49:00.000Z',
            });
          }
          if (req.method === 'PATCH' && req.pathname === '/api/v1/drive/items/srv_ord_file') {
            return json({
              id: 'srv_ord_file',
              kind: 'file',
              name: 'order-renamed.txt',
              path: '/order-renamed.txt',
              size_bytes: 5,
              write_etag: '"w-ord-3"',
              starred: false,
              hidden: false,
              modified_at: '2026-12-23T10:50:00.000Z',
            });
          }
          if (req.method === 'POST' && req.pathname === '/api/v1/drive/items/transfer') {
            return json({
              items: [
                {
                  id: 'srv_ord_file',
                  kind: 'file',
                  name: 'order.txt',
                  path: '/Dest/order.txt',
                  parent_id: 'fld_dest',
                  size_bytes: 5,
                  write_etag: '"w-ord-4"',
                  starred: false,
                  hidden: false,
                  modified_at: '2026-12-23T10:50:00.000Z',
                },
              ],
            });
          }
          if (req.method === 'POST' && req.pathname === '/api/v1/drive/trash/impact') {
            return json({ active_share_count: 0, affected_item_count: 1 });
          }
          if (req.method === 'POST' && req.pathname === '/api/v1/drive/trash') {
            return new Response(null, { status: 204 });
          }
          return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
        });

        switch (ruleKind) {
          case 'folder.create':
            await enqueueDriveFolderCreate(
              harness.engine,
              harness.durableStore,
              { name: 'OrderFld', parentId: null, driveStore: harness.driveStore },
              harness.driveStagingStore,
            );
            break;
          case 'file.create':
            await enqueueDriveFileCreate(
              harness.engine,
              harness.durableStore,
              {
                name: 'order.txt',
                parentId: null,
                textContent: 'hello',
                driveStore: harness.driveStore,
              },
              harness.driveStagingStore,
            );
            break;
          case 'file.edit':
            await enqueueDriveFileEdit(
              harness.engine,
              harness.durableStore,
              {
                itemId: 'srv_ord_file',
                name: 'order.txt',
                parentId: null,
                textContent: 'hello',
                baseWriteEtag: '"w-ord-1"',
                driveStore: harness.driveStore,
              },
              harness.driveStagingStore,
            );
            break;
          case 'item.rename':
            await enqueueDriveItemRename(
              harness.engine,
              {
                itemId: 'srv_ord_file',
                kind: 'file',
                previousName: 'order.txt',
                name: 'order-renamed.txt',
                parentId: null,
                driveStore: harness.driveStore,
              },
              harness.durableStore,
              harness.driveStagingStore,
            );
            break;
          case 'item.move':
            await enqueueDriveItemMove(
              harness.engine,
              harness.durableStore,
              {
                itemId: 'srv_ord_file',
                kind: 'file',
                name: 'order.txt',
                sourceParentId: null,
                destinationId: 'fld_dest',
                driveStore: harness.driveStore,
              },
              harness.driveStagingStore,
            );
            break;
          case 'item.trash':
            await enqueueDriveItemTrash(
              harness.engine,
              {
                itemId: 'srv_ord_file',
                kind: 'file',
                name: 'order.txt',
                parentId: null,
                driveStore: harness.driveStore,
              },
              harness.durableStore,
              harness.driveStagingStore,
            );
            break;
        }

        harness.eventTimeline.length = 0;
        await harness.engine.start();
        expect((await harness.engine.flush()).counts.total).toBe(0);

        const firstHttpIdx = harness.eventTimeline.findIndex((e) => e.startsWith('http:'));
        const firstFenceIdx = harness.eventTimeline.indexOf('captureFenceToken');
        const firstGenIdx = harness.eventTimeline.indexOf('captureGeneration');
        expect(firstHttpIdx).toBeGreaterThan(0);
        expect(firstFenceIdx).toBeGreaterThanOrEqual(0);
        expect(firstGenIdx).toBeGreaterThanOrEqual(0);
        expect(firstFenceIdx).toBeLessThan(firstHttpIdx);
        expect(firstGenIdx).toBeLessThan(firstHttpIdx);
      } finally {
        await harness.cleanup();
      }
    },
  );
});
