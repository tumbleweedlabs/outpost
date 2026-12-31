/** @jest-environment node */
import { serializeCacheFtsWrite } from '../../storage/cache-db';
import {
  createDiskFullGuard,
  decodeLocalCacheCursor,
  DEFAULT_TOMBSTONE_FENCE_MAX_ENTRIES,
  deleteCacheValue,
  encodeLocalCacheCursor,
  isDiskFullError,
  isLocalCacheCursor,
  LOCAL_CACHE_CURSOR_PREFIX,
  parseCacheValueEnvelope,
  readCacheValue,
  readCacheValueEnvelope,
  resolveLocalCacheOffset,
  runWithDiskFullGuard,
  writeCacheValueEnvelope,
} from './index';
import { createDeferred, createStoreCoreTestContext, flushMicrotasks } from './test-harness';

describe('mobile/src/stores/core — StoreWriteQueue, TombstoneFenceRegistry, envelopes, cursors & disk-full (#1688)', () => {
  describe('StoreWriteQueue', () => {
    it('serializes operations FIFO per lane, isolates failures, and supports fire-and-forget scheduling', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const order: string[] = [];
        const gate1 = createDeferred();
        const bgErrors: unknown[] = [];

        const h2 = await createStoreCoreTestContext({
          coreBundleOptions: {
            onBackgroundError: (err) => {
              bgErrors.push(err);
            },
          },
        });

        try {
          const op1 = h.core.queue.enqueue('tasks:view:all', async () => {
            order.push('op1:start');
            await gate1.promise;
            order.push('op1:end');
            return 'first';
          });
          const op2 = h.core.queue.enqueue('tasks:view:all', async () => {
            order.push('op2:fail');
            throw new Error('transient logic error');
          });
          const op3 = h.core.queue.enqueue('tasks:view:all', async () => {
            order.push('op3:run');
            return 'third';
          });

          // Different lane executes independently without waiting on tasks:view:all.
          const otherLane = h.core.queue.enqueue('tasks:stages', async () => {
            order.push('other:run');
            return 'other';
          });

          await flushMicrotasks();
          expect(order).toEqual(['op1:start', 'other:run']);
          expect(await otherLane).toEqual({ ok: true, skipped: false, value: 'other' });

          gate1.resolve();
          expect(await op1).toEqual({ ok: true, skipped: false, value: 'first' });
          await expect(op2).rejects.toThrow('transient logic error');
          expect(await op3).toEqual({ ok: true, skipped: false, value: 'third' });
          expect(order).toEqual(['op1:start', 'other:run', 'op1:end', 'op2:fail', 'op3:run']);

          // Fire-and-forget schedule catches non-disk-full errors cleanly and preserves FIFO.
          const bgOrder: string[] = [];
          h2.core.queue.schedule('bg:lane', async () => {
            bgOrder.push('bg1');
            throw new Error('background boom');
          });
          h2.core.queue.scheduleOrAwait('bg:lane', true, async () => {
            bgOrder.push('bg2');
          });
          await h2.core.queue.drain();
          expect(bgOrder).toEqual(['bg1', 'bg2']);
          expect(bgErrors).toHaveLength(1);
          expect((bgErrors[0] as Error).message).toBe('background boom');
        } finally {
          await h2.cleanup();
        }
      } finally {
        await h.cleanup();
      }
    });

    it('supports scope.runTransaction, scope.runDatabase, scope.runChunked, and FTS re-entrancy without deadlocking', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const res = await h.core.queue.enqueue(
          'tasks:compound',
          async (scope) => {
            const txRes = await scope.runTransaction(
              async (tx) => {
                await tx.run(
                  'INSERT INTO cache_values (key, value_json, updated_at) VALUES (?, ?, ?)',
                  ['scope:tx', '"v1"', '2026-12-31T00:00:00.000Z'],
                );
                return 'tx-ok';
              },
              { useFtsLane: true },
            );
            const chunkRes = await scope.runChunked({
              useFtsLane: true,
              chunkSize: 2,
              items: ['scope:c1', 'scope:c2', 'scope:c3'],
              writeChunk: async (tx, chunk) => {
                for (const key of chunk) {
                  await tx.run(
                    'INSERT INTO cache_values (key, value_json, updated_at) VALUES (?, ?, ?)',
                    [key, JSON.stringify(key), '2026-12-31T00:00:00.000Z'],
                  );
                }
              },
            });
            const dbRes = await scope.runDatabase(async (db) => {
              const rows = await db.getAll<{ key: string }>(
                'SELECT key FROM cache_values ORDER BY key ASC',
              );
              return rows.map((r) => r.key);
            });
            return { txRes, chunkRes, dbRes };
          },
          { useFtsLane: true },
        );

        expect(res).toEqual({
          ok: true,
          skipped: false,
          value: {
            txRes: { ok: true, skipped: false, value: 'tx-ok' },
            chunkRes: { ok: true, processedCount: 3, chunksCommitted: 2, stoppedReason: null },
            dbRes: {
              ok: true,
              skipped: false,
              value: ['scope:c1', 'scope:c2', 'scope:c3', 'scope:tx'],
            },
          },
        });
      } finally {
        await h.cleanup();
      }
    });

    it('composes outer and inner AbortSignals and DiskFullGuards inside StoreWriteLaneScope', async () => {
      const h = await createStoreCoreTestContext();
      try {
        // 1. Outer AbortSignal aborted after task starts still aborts inner scope.runTransaction
        //    even when the inner call supplies a fresh non-aborted AbortSignal.
        const outerController = new AbortController();
        const innerFreshController = new AbortController();
        let innerRan = false;

        const signalResult = await h.core.queue.enqueue(
          'tasks:composed-signals',
          async (scope) => {
            outerController.abort();
            return scope.runTransaction(
              async () => {
                innerRan = true;
                return 'should-not-run';
              },
              { signal: innerFreshController.signal },
            );
          },
          { signal: outerController.signal },
        );

        expect(innerRan).toBe(false);
        expect(signalResult).toEqual({
          ok: true,
          skipped: false,
          value: { ok: false, skipped: true, reason: 'aborted' },
        });

        // 2. Composed outer + inner DiskFullGuards: disk-full inside inner trips BOTH guards,
        //    and a pre-tripped outer guard skips subsequent inner calls without touching SQLite.
        const outerGuard = createDiskFullGuard();
        const innerGuard = createDiskFullGuard();
        const diskFullErr = Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
          errcode: 13,
        });
        h.sqlite.failNextTransaction(diskFullErr);

        const guardResult = await h.core.queue.enqueue(
          'tasks:composed-guards',
          async (scope) => {
            const first = await scope.runTransaction(async () => 'fail', {
              diskFullGuard: innerGuard,
            });
            const txBeforeSecond = h.sqlite.getTransactionCount();
            const second = await scope.runTransaction(async () => 'skip', {
              diskFullGuard: createDiskFullGuard(),
            });
            return { first, second, txDelta: h.sqlite.getTransactionCount() - txBeforeSecond };
          },
          { diskFullGuard: outerGuard },
        );

        expect(outerGuard.isDiskFull()).toBe(true);
        expect(innerGuard.isDiskFull()).toBe(true);
        expect(guardResult).toEqual({
          ok: true,
          skipped: false,
          value: {
            first: { ok: false, skipped: true, reason: 'disk_full', error: diskFullErr },
            second: { ok: false, skipped: true, reason: 'disk_full', error: diskFullErr },
            txDelta: 0,
          },
        });
      } finally {
        await h.cleanup();
      }
    });

    it('fires onDiskFull at most once when an enqueue task rethrows a disk-full error from scope.runTransaction', async () => {
      const h = await createStoreCoreTestContext();
      try {
        // Stateless mode: inner scope.runTransaction reports disk-full, outer rethrows same error.
        const enospc = Object.assign(new Error('ENOSPC: no space left on device'), {
          code: 'ENOSPC',
        });
        h.sqlite.failNextTransaction(enospc);

        const statelessRes = await h.core.queue.enqueue(
          'tasks:rethrow-stateless',
          async (scope) => {
            const inner = await scope.runTransaction(async () => 'fail');
            if (!inner.ok && inner.reason === 'disk_full') {
              throw inner.error;
            }
            return 'ok';
          },
        );

        expect(statelessRes).toEqual({
          ok: false,
          skipped: true,
          reason: 'disk_full',
          error: enospc,
        });
        expect(h.diskFullErrors).toEqual([enospc]);

        // Per-run guard mode: inner scope.runTransaction trips guard, outer rethrows same error.
        const guardNotifications: unknown[] = [];
        const guard = h.ctx.createDiskFullGuard({
          onDiskFull: (err) => guardNotifications.push(err),
        });
        const sqliteFull = Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
          errcode: 13,
        });
        h.sqlite.failNextTransaction(sqliteFull);

        const guardedRes = await h.core.queue.enqueue(
          'tasks:rethrow-guarded',
          async (scope) => {
            const inner = await scope.runTransaction(async () => 'fail');
            if (!inner.ok && inner.reason === 'disk_full') {
              throw inner.error;
            }
            return 'ok';
          },
          { diskFullGuard: guard },
        );

        expect(guardedRes).toEqual({
          ok: false,
          skipped: true,
          reason: 'disk_full',
          error: sqliteFull,
        });
        expect(guardNotifications).toEqual([sqliteFull]);
        expect(h.diskFullErrors).toEqual([enospc, sqliteFull]);
      } finally {
        await h.cleanup();
      }
    });

    it('yields between bounded chunked transactions so normal UI reads interleave ahead of background bulk writes', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const events: string[] = [];
        const chunk1Entered = createDeferred();
        const releaseChunk1 = createDeferred();

        const chunkedPromise = h.core.queue.runChunked({
          laneKey: 'tasks:bulk',
          priority: 'background',
          chunkSize: 2,
          items: ['k1', 'k2', 'k3', 'k4'],
          writeChunk: async (tx, chunk, meta) => {
            events.push(`chunk:${meta.chunkIndex}:start`);
            for (const key of chunk) {
              await tx.run(
                `INSERT INTO cache_values (key, value_json, updated_at)
                 VALUES (?, ?, ?)
                 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
                [key, JSON.stringify({ key }), '2026-12-31T00:00:00.000Z'],
              );
            }
            if (meta.chunkIndex === 0) {
              chunk1Entered.resolve();
              await releaseChunk1.promise;
            }
            events.push(`chunk:${meta.chunkIndex}:end`);
          },
        });

        await chunk1Entered.promise;

        // Enqueue a normal-priority UI read while chunk 1 is still executing.
        const uiReadPromise = h.cache.withDatabase(
          async (db) => {
            events.push('ui:normal-read');
            return db.getAll<{ key: string }>('SELECT key FROM cache_values ORDER BY key ASC');
          },
          { priority: 'normal' },
        );

        releaseChunk1.resolve();
        const [uiRows, chunkRes] = await Promise.all([uiReadPromise, chunkedPromise]);

        expect(chunkRes).toEqual({
          ok: true,
          processedCount: 4,
          chunksCommitted: 2,
          stoppedReason: null,
        });
        expect(uiRows.map((r) => r.key)).toEqual(['k1', 'k2']);
        expect(events).toEqual([
          'chunk:0:start',
          'chunk:0:end',
          'ui:normal-read',
          'chunk:1:start',
          'chunk:1:end',
        ]);
      } finally {
        await h.cleanup();
      }
    });

    it('passes the rebuild-overtake race test: validates expectedGeneration inside withTransaction/withDatabase and leaves the fresh DB empty', async () => {
      const h = await createStoreCoreTestContext();
      try {
        // Seed a pre-rebuild row so we also verify rebuild clears prior state.
        await h.cache.setValue('pre_rebuild_seed', { seeded: true });

        const holdEntered = createDeferred();
        const releaseHold = createDeferred();

        // 1. Hold an active operation on CacheStore so subsequent queued background ops wait.
        const holdPromise = h.cache.withDatabase(async () => {
          holdEntered.resolve();
          await releaseHold.promise;
        });
        await holdEntered.promise;

        // 2. Capture expectedGeneration BEFORE rebuild and queue background writes.
        const expectedGeneration = h.core.queue.captureGeneration();
        expect(expectedGeneration).toBe(0);

        let txCallbackInvoked = false;
        let dbCallbackInvoked = false;
        let chunkCallbackInvoked = false;

        const queuedTxWrite = h.core.queue.runTransaction(
          async (tx) => {
            txCallbackInvoked = true;
            await tx.run(
              'INSERT INTO cache_values (key, value_json, updated_at) VALUES (?, ?, ?)',
              ['stale_tx_key', '"stale"', '2026-12-31T00:00:00.000Z'],
            );
          },
          { laneKey: 'lane:tx', priority: 'background', expectedGeneration },
        );

        const queuedDbWrite = h.core.queue.runDatabase(
          async (db) => {
            dbCallbackInvoked = true;
            await db.run(
              'INSERT INTO cache_values (key, value_json, updated_at) VALUES (?, ?, ?)',
              ['stale_db_key', '"stale"', '2026-12-31T00:00:00.000Z'],
            );
          },
          { laneKey: 'lane:db', priority: 'background', expectedGeneration },
        );

        const queuedChunkedWrite = h.core.queue.runChunked({
          laneKey: 'lane:chunked',
          priority: 'background',
          expectedGeneration,
          chunkSize: 1,
          items: ['stale_chunk_1', 'stale_chunk_2'],
          writeChunk: async (tx, chunk) => {
            chunkCallbackInvoked = true;
            for (const key of chunk) {
              await tx.run(
                'INSERT INTO cache_values (key, value_json, updated_at) VALUES (?, ?, ?)',
                [key, '"stale"', '2026-12-31T00:00:00.000Z'],
              );
            }
          },
        });

        await flushMicrotasks();

        // 3. Invoke cache.rebuild() — its lifecycle barrier overtakes all queued background ops!
        const rebuildPromise = h.cache.rebuild();

        // 4. Release the hold op so rebuild runs first, then overtaken background callbacks run.
        releaseHold.resolve();

        const [, , txOutcome, dbOutcome, chunkOutcome] = await Promise.all([
          holdPromise,
          rebuildPromise,
          queuedTxWrite,
          queuedDbWrite,
          queuedChunkedWrite,
        ]);

        expect(h.cache.getRebuildGeneration()).toBe(1);
        expect(txOutcome).toEqual({ ok: false, skipped: true, reason: 'stale_generation' });
        expect(dbOutcome).toEqual({ ok: false, skipped: true, reason: 'stale_generation' });
        expect(chunkOutcome).toEqual({
          ok: false,
          processedCount: 0,
          chunksCommitted: 0,
          stoppedReason: 'stale_generation',
        });
        expect(txCallbackInvoked).toBe(false);
        expect(dbCallbackInvoked).toBe(false);
        expect(chunkCallbackInvoked).toBe(false);

        // Fresh rebuilt cache.db must contain zero pre-rebuild rows.
        const freshRows = await h.cache.withDatabase((db) =>
          db.getAll<{ key: string }>('SELECT key FROM cache_values'),
        );
        expect(freshRows).toEqual([]);
      } finally {
        await h.cleanup();
      }
    });

    it('cancels queued unstarted work and drains any active transaction on registerSessionTeardown / teardownSignal strictly before storage.close()', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const op1Started = createDeferred();
        const releaseOp1 = createDeferred();
        let op2Ran = false;
        let op3Ran = false;

        // Op 1 enters an active SQLite transaction and pauses.
        const op1Promise = h.core.queue.runTransaction(
          async (tx) => {
            h.events.push('op1:start');
            op1Started.resolve();
            await releaseOp1.promise;
            await tx.run(
              'INSERT INTO cache_values (key, value_json, updated_at) VALUES (?, ?, ?)',
              ['active_before_close', '"committed"', '2026-12-31T00:00:00.000Z'],
            );
            h.events.push('op1:commit');
            return 'done';
          },
          { laneKey: 'tasks:items' },
        );

        await op1Started.promise;

        // Op 2 and Op 3 sit queued unstarted behind Op 1 on the same lane.
        const op2Promise = h.core.queue.runTransaction(
          async () => {
            op2Ran = true;
          },
          { laneKey: 'tasks:items' },
        );
        h.core.queue.schedule('tasks:items', async () => {
          op3Ran = true;
        });

        expect(h.core.queue.activeCount()).toBe(1);
        expect(h.core.queue.pendingCount()).toBe(2);

        // Trigger session teardown (aborts teardownSignal -> drains registered teardown -> closes cache.db).
        const teardownPromise = h.runSessionTeardown();

        // Queued unstarted work cancels immediately; storage.close() waits on active Op 1.
        expect(await op2Promise).toEqual({ ok: false, skipped: true, reason: 'teardown' });
        expect(op2Ran).toBe(false);
        expect(op3Ran).toBe(false);
        await flushMicrotasks();
        expect(h.events).not.toContain('storage:close');

        // Post-teardown submissions reject cleanly as skipped without touching SQLite.
        const postTeardown = await h.core.queue.runTransaction(async () => 'never');
        expect(postTeardown).toEqual({ ok: false, skipped: true, reason: 'teardown' });

        // Release Op 1 so teardown drains cleanly and then closes storage.
        releaseOp1.resolve();
        expect(await op1Promise).toEqual({ ok: true, skipped: false, value: 'done' });
        await teardownPromise;

        expect(h.events).toEqual([
          'op1:start',
          'teardown:start',
          'op1:commit',
          'teardown:done',
          'storage:close',
        ]);
      } finally {
        await h.cleanup();
      }
    });

    it('settles teardown immediately without stalling when a queued op is blocked on an external serializeCacheFtsWrite holder', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const legacyStarted = createDeferred();
        const releaseLegacy = createDeferred();
        let blockedOpRan = false;

        // External legacy writer holds the shared serializeCacheFtsWrite lane indefinitely.
        const legacyOp = serializeCacheFtsWrite(h.cache, async () => {
          legacyStarted.resolve();
          await releaseLegacy.promise;
        });
        await legacyStarted.promise;

        // Store FTS write is parked waiting for the external legacy holder (not yet active in SQLite).
        const ftsWritePromise = h.core.queue.runTransaction(
          async () => {
            blockedOpRan = true;
            return 'should-not-run';
          },
          { laneKey: 'tasks:fts-wait', useFtsLane: true },
        );

        await flushMicrotasks();
        expect(h.core.queue.activeCount()).toBe(0);

        // Teardown resolves immediately without waiting on releaseLegacy!
        await h.core.queue.teardown();
        expect(await ftsWritePromise).toEqual({ ok: false, skipped: true, reason: 'teardown' });
        expect(blockedOpRan).toBe(false);

        // Releasing the external legacy writer afterwards runs the queued callback as a pure no-op.
        releaseLegacy.resolve();
        await legacyOp;
        await flushMicrotasks();
        expect(blockedOpRan).toBe(false);
      } finally {
        await h.cleanup();
      }
    });

    it('stops a multi-chunk write between chunks when teardownSignal aborts', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const chunk1Started = createDeferred();
        const releaseChunk1 = createDeferred();
        const chunksSeen: number[] = [];

        const chunkedPromise = h.core.queue.runChunked({
          laneKey: 'tasks:chunked-teardown',
          chunkSize: 1,
          items: ['a', 'b', 'c'],
          writeChunk: async (_tx, _chunk, meta) => {
            chunksSeen.push(meta.chunkIndex);
            if (meta.chunkIndex === 0) {
              chunk1Started.resolve();
              await releaseChunk1.promise;
            }
          },
        });

        await chunk1Started.promise;
        const teardownPromise = h.runSessionTeardown();
        releaseChunk1.resolve();

        const res = await chunkedPromise;
        await teardownPromise;

        expect(chunksSeen).toEqual([0]);
        expect(res).toEqual({
          ok: false,
          processedCount: 1,
          chunksCommitted: 1,
          stoppedReason: 'teardown',
        });
      } finally {
        await h.cleanup();
      }
    });

    it('shares the exact serializeCacheFtsWrite lane with legacy FTS5 writers in both directions', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const events: string[] = [];

        // Direction 1: legacy FTS5 writer holds lane -> StoreWriteQueue(useFtsLane: true) waits.
        const legacyStarted = createDeferred();
        const releaseLegacy = createDeferred();
        const legacyOp = serializeCacheFtsWrite(h.cache, async () => {
          events.push('legacy:start');
          legacyStarted.resolve();
          await releaseLegacy.promise;
          events.push('legacy:end');
        });
        await legacyStarted.promise;

        const storeFtsOp = h.core.queue.runTransaction(
          async () => {
            events.push('store:fts');
          },
          { laneKey: 'tasks:fts', useFtsLane: true },
        );

        await flushMicrotasks();
        expect(events).toEqual(['legacy:start']);

        releaseLegacy.resolve();
        await Promise.all([legacyOp, storeFtsOp]);
        expect(events).toEqual(['legacy:start', 'legacy:end', 'store:fts']);

        // Direction 2: StoreWriteQueue chunked FTS write holds lane -> legacy writer waits until all chunks finish.
        const events2: string[] = [];
        const storeChunk1Started = createDeferred();
        const releaseStoreChunk1 = createDeferred();

        const storeChunkedFts = h.core.queue.runChunked({
          laneKey: 'tasks:fts-chunked',
          useFtsLane: true,
          chunkSize: 1,
          items: ['item_1', 'item_2'],
          writeChunk: async (_tx, _chunk, meta) => {
            events2.push(`store:chunk:${meta.chunkIndex}`);
            if (meta.chunkIndex === 0) {
              storeChunk1Started.resolve();
              await releaseStoreChunk1.promise;
            }
          },
        });
        await storeChunk1Started.promise;

        const legacyAfterStore = serializeCacheFtsWrite(h.cache, async () => {
          events2.push('legacy:after-store');
        });

        await flushMicrotasks();
        expect(events2).toEqual(['store:chunk:0']);

        releaseStoreChunk1.resolve();
        await Promise.all([storeChunkedFts, legacyAfterStore]);
        expect(events2).toEqual(['store:chunk:0', 'store:chunk:1', 'legacy:after-store']);
      } finally {
        await h.cleanup();
      }
    });
  });

  describe('TombstoneFenceRegistry', () => {
    it('fences per-ID and normalized lowercase ref synchronously, drops only fenced rows from stale upserts, preserves post-fence refetches, and clears on post-commit supersede or restore', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const { fences } = h.core;

        // 1. Stale in-flight fetch captures token BEFORE synchronous delete/404 fences.
        const staleToken = fences.captureFetchToken();

        // 2. Synchronously fence deleted ID + uncached mixed-case T- ref.
        const idFenceEpoch = fences.fenceId('tasks', 'tsk_deleted');
        const refFenceEpoch = fences.fenceRef('tasks', '  T-42 ');
        expect(idFenceEpoch).toBeGreaterThan(staleToken);
        expect(refFenceEpoch).toBeGreaterThan(idFenceEpoch);

        // 3. Post-fence refetch captures a newer token AFTER both fences.
        const freshToken = fences.captureFetchToken();
        expect(freshToken).toBeGreaterThan(refFenceEpoch);

        interface MockTask {
          readonly id: string;
          readonly ref: string;
        }
        const batch: readonly MockTask[] = [
          { id: 'tsk_deleted', ref: 'T-10' },
          { id: 'tsk_ref_404', ref: 't-42' },
          { id: 'tsk_keep', ref: 'T-99' },
        ];

        // Stale upsert drops ONLY the individually fenced items; unrelated tsk_keep survives.
        const staleFiltered = fences.filterUnfenced('tasks', batch, staleToken, (t) => ({
          id: t.id,
          ref: t.ref,
        }));
        expect(staleFiltered.kept.map((t) => t.id)).toEqual(['tsk_keep']);
        expect(staleFiltered.dropped.map((t) => t.id)).toEqual(['tsk_deleted', 'tsk_ref_404']);

        // Cross-App isolation: fencing tasks/tsk_deleted must NOT fence mail/tsk_deleted.
        expect(fences.isIdFenced('mail', 'tsk_deleted', staleToken)).toBe(false);
        // ID and ref namespaces never collide.
        expect(fences.isIdFenced('tasks', 't-42', staleToken)).toBe(false);
        expect(fences.isRefFenced('tasks', 'tsk_deleted', staleToken)).toBe(false);

        // Stale token cannot supersede a newer fence.
        expect(
          fences.supersedeEntity('tasks', { id: 'tsk_deleted', ref: 'T-42' }, staleToken),
        ).toBe(false);
        expect(fences.isIdFenced('tasks', 'tsk_deleted', staleToken)).toBe(true);

        // Post-fence refetch is NEVER blocked by older fences; filterUnfenced is pure read-only.
        const freshFiltered = fences.filterUnfenced('tasks', batch, freshToken, (t) => ({
          id: t.id,
          ref: t.ref,
        }));
        expect(freshFiltered.kept.map((t) => t.id)).toEqual([
          'tsk_deleted',
          'tsk_ref_404',
          'tsk_keep',
        ]);
        expect(freshFiltered.dropped).toEqual([]);
        expect(fences.size()).toBe(2);

        // Explicit post-commit supersede clears fences strictly older than freshToken.
        expect(
          fences.supersedeEntities(
            'tasks',
            freshFiltered.kept.map((t) => ({ id: t.id, ref: t.ref })),
            freshToken,
          ),
        ).toBe(2);
        expect(fences.size()).toBe(0);

        // Explicit local restore clears a fence unconditionally even for an older token.
        const olderToken = fences.captureFetchToken();
        fences.fenceEntity('tasks', { id: 'tsk_restored', ref: 'T-77' });
        expect(fences.isEntityFenced('tasks', { id: 'tsk_restored' }, olderToken)).toBe(true);
        expect(fences.isEntityFenced('tasks', { ref: 't-77' }, olderToken)).toBe(true);

        expect(fences.clearEntity('tasks', { id: 'tsk_restored', ref: 'T-77' })).toBe(true);
        expect(
          fences.isEntityFenced('tasks', { id: 'tsk_restored', ref: 't-77' }, olderToken),
        ).toBe(false);
      } finally {
        await h.cleanup();
      }
    });

    it('bounds memory per App with an evicted floor epoch so 3,000 fenced IDs keep pre-fence fetches fenced without evicting other Apps or blocking post-fence refetches', async () => {
      const h = await createStoreCoreTestContext();
      try {
        const { fences } = h.core;

        const preDeleteTasksToken = fences.captureFetchToken();
        const preDeleteMailToken = fences.captureFetchToken();

        // Record an active Tasks fence before Mail floods its own cap.
        fences.fenceId('tasks', 'tsk_important');

        // Flood Mail with 3,000 tombstones (> DEFAULT_TOMBSTONE_FENCE_MAX_ENTRIES = 2048).
        const mailIds = Array.from({ length: 3_000 }, (_, i) => `msg_${i}`);
        fences.fenceIds('mail', mailIds);

        // Mail's map is strictly capped at 2,048 entries, and Tasks's fence was NOT evicted.
        expect(fences.sizeForApp('mail')).toBe(DEFAULT_TOMBSTONE_FENCE_MAX_ENTRIES);
        expect(fences.sizeForApp('tasks')).toBe(1);
        expect(fences.isIdFenced('tasks', 'tsk_important', preDeleteTasksToken)).toBe(true);
        // Mail's cap overflow does NOT set Tasks's evicted floor epoch.
        expect(fences.isIdFenced('tasks', 'tsk_unrelated', preDeleteTasksToken)).toBe(false);

        // Every pre-delete Mail ID (including msg_0 evicted from the map!) stays fenced via evictedFloorEpoch.
        expect(fences.isIdFenced('mail', 'msg_0', preDeleteMailToken)).toBe(true);
        expect(fences.isIdFenced('mail', 'msg_500', preDeleteMailToken)).toBe(true);
        expect(fences.isIdFenced('mail', 'msg_2999', preDeleteMailToken)).toBe(true);

        // A post-fence Mail refetch captured AFTER the 3,000 deletes passes through cleanly!
        const postDeleteMailToken = fences.captureFetchToken();
        expect(fences.isIdFenced('mail', 'msg_0', postDeleteMailToken)).toBe(false);
        expect(fences.isIdFenced('mail', 'msg_2999', postDeleteMailToken)).toBe(false);

        // clearAll resets both per-App maps and evicted floor epochs.
        fences.clearAll();
        expect(fences.size()).toBe(0);
        expect(fences.isIdFenced('mail', 'msg_0', preDeleteMailToken)).toBe(false);
      } finally {
        await h.cleanup();
      }
    });

    it('supports historical atEpoch fencing without advancing epoch, downgrading higher fences, or corrupting LRU evictedFloorEpoch', async () => {
      const h = await createStoreCoreTestContext({
        coreBundleOptions: { fences: { maxEntries: 2 } },
      });
      try {
        const { fences } = h.core;

        const staleToken = fences.captureFetchToken(); // 1
        const markEpoch = fences.fenceId('tasks', 'tsk_parent'); // 2
        const postMarkToken = fences.captureFetchToken(); // 3
        expect(fences.currentEpoch()).toBe(3);

        // Historical atEpoch records at markEpoch (2) without advancing currentEpoch().
        expect(fences.fenceIds('tasks', ['tsk_sub_1'], { atEpoch: markEpoch })).toBe(markEpoch);
        expect(fences.currentEpoch()).toBe(3);
        expect(fences.isIdFenced('tasks', 'tsk_sub_1', staleToken)).toBe(true);
        expect(fences.isIdFenced('tasks', 'tsk_sub_1', postMarkToken)).toBe(false);

        // Never downgrades an existing higher fence epoch for the same key.
        const higherEpoch = fences.fenceEntity('tasks', { id: 'tsk_sub_1', ref: 'T-55' }); // 4
        expect(higherEpoch).toBe(4);
        expect(fences.fenceId('tasks', 'tsk_sub_1', { atEpoch: markEpoch })).toBe(higherEpoch);
        expect(fences.fenceRef('tasks', 't-55', { atEpoch: markEpoch })).toBe(higherEpoch);
        expect(fences.isIdFenced('tasks', 'tsk_sub_1', postMarkToken)).toBe(true);
        expect(fences.isRefFenced('tasks', 'T-55', postMarkToken)).toBe(true);

        // Clamps future atEpoch to currentEpoch() rather than jumping ahead.
        const epochNow = fences.currentEpoch();
        expect(fences.fenceId('drive', 'drv_clamped', { atEpoch: 999 })).toBe(epochNow);
        expect(fences.currentEpoch()).toBe(epochNow);

        // LRU overflow with mixed epochs keeps evictedFloorEpoch monotonically accurate.
        const e1 = fences.fenceId('notes', 'nt_a'); // e1
        const e2 = fences.fenceId('notes', 'nt_b'); // e2 (> e1)
        // Evicts nt_a (epoch e1) -> evictedFloorEpoch = e1.
        fences.fenceId('notes', 'nt_c', { atEpoch: e1 });
        // Evicts nt_b (epoch e2) -> evictedFloorEpoch = e2.
        const e3 = fences.fenceId('notes', 'nt_d');
        // Evicts nt_c (epoch e1) -> evictedFloorEpoch stays e2 (never downgraded!).
        fences.fenceId('notes', 'nt_e');

        expect(fences.isIdFenced('notes', 'nt_a', e1)).toBe(true);
        expect(fences.isIdFenced('notes', 'nt_b', e2)).toBe(true);
        expect(fences.isIdFenced('notes', 'nt_c', e2)).toBe(true);
        expect(fences.isIdFenced('notes', 'nt_unseen', e3)).toBe(false);
      } finally {
        await h.cleanup();
      }
    });
  });

  describe('Relocated isDiskFullError & stateless vs per-run DiskFullGuard recovery', () => {
    it('detects SQLite errcode, extended errcode, iOS 640, Android SQLiteFullException, ENOSPC/EDQUOT, and nested causes while rethrowing non-disk-full errors', async () => {
      expect(
        isDiskFullError(
          Object.assign(new Error('SQLITE_FULL: database or disk is full'), { errcode: 13 }),
        ),
      ).toBe(true);
      // Extended SQLite full error code (low 8 bits === 13).
      expect(isDiskFullError(Object.assign(new Error('extended full'), { errcode: 269 }))).toBe(
        true,
      );
      // iOS Cocoa NSFileWriteOutOfSpaceError (code 640).
      expect(isDiskFullError(Object.assign(new Error('Cocoa error'), { code: 640 }))).toBe(true);
      expect(isDiskFullError(Object.assign(new Error('write failed'), { code: 'ENOSPC' }))).toBe(
        true,
      );
      expect(isDiskFullError(Object.assign(new Error('quota hit'), { code: 'EDQUOT' }))).toBe(true);
      expect(
        isDiskFullError(
          new Error('wrapper', {
            cause: Object.assign(new Error('android.database.sqlite.SQLiteFullException'), {
              code: 'SQLITE_FULL',
            }),
          }),
        ),
      ).toBe(true);
      expect(
        isDiskFullError(new Error('outer', { cause: new Error('no space left on device') })),
      ).toBe(true);

      // Circular cause chains terminate cleanly without throwing.
      const cyclic: { message: string; cause?: unknown } = { message: 'ordinary error' };
      cyclic.cause = cyclic;
      expect(isDiskFullError(cyclic)).toBe(false);

      expect(isDiskFullError(Object.assign(new Error('SQLITE_BUSY: locked'), { errcode: 5 }))).toBe(
        false,
      );

      // Non-disk-full errors must NEVER be swallowed by runWithDiskFullGuard.
      await expect(
        runWithDiskFullGuard(async () => {
          throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
        }),
      ).rejects.toThrow('SQLITE_BUSY');
    });

    it('recovers cleanly after transient ENOSPC in stateless mode while halting remaining chunks in per-run DiskFullGuard mode', async () => {
      const h = await createStoreCoreTestContext();
      try {
        // 1. Stateless default mode (no diskFullGuard supplied): transient ENOSPC fails write #1
        //    and notifies ctx.onDiskFull, but does NOT latch the session — write #2 succeeds!
        const enospc = Object.assign(new Error('ENOSPC: no space left on device'), {
          code: 'ENOSPC',
        });
        h.sqlite.failNextTransaction(enospc);

        const failedWrite = await h.core.queue.runTransaction(async (tx) => {
          await tx.run('INSERT INTO cache_values (key, value_json, updated_at) VALUES (?, ?, ?)', [
            'k_enospc',
            '"v"',
            '2026-12-31T00:00:00.000Z',
          ]);
        });
        expect(failedWrite).toEqual({
          ok: false,
          skipped: true,
          reason: 'disk_full',
          error: enospc,
        });
        expect(h.diskFullErrors).toEqual([enospc]);

        // Subsequent stateless write succeeds normally after transient ENOSPC clears.
        const recoveredWrite = await h.core.queue.runTransaction(async (tx) => {
          await tx.run('INSERT INTO cache_values (key, value_json, updated_at) VALUES (?, ?, ?)', [
            'k_recovered',
            '"ok"',
            '2026-12-31T00:00:00.000Z',
          ]);
          return 'recovered';
        });
        expect(recoveredWrite).toEqual({ ok: true, skipped: false, value: 'recovered' });
        expect(await h.cache.getValue('k_recovered')).toBe('ok');

        // Non-disk-full errors propagate untouched from StoreWriteQueue.
        h.sqlite.failNextTransaction(
          Object.assign(new Error('SQLITE_BUSY: locked'), { errcode: 5 }),
        );
        await expect(h.core.queue.runTransaction(async () => 'never')).rejects.toThrow(
          'SQLITE_BUSY',
        );

        // 2. Per-run DiskFullGuard mode: SQLITE_FULL on chunk 2 halts remaining chunks cleanly
        //    and short-circuits subsequent writes sharing that guard without touching SQLite.
        const perRunNotifications: unknown[] = [];
        const perRunGuard = h.ctx.createDiskFullGuard({
          onDiskFull: (err) => perRunNotifications.push(err),
        });
        const sqliteFull = Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
          errcode: 13,
        });
        const nextTxNum = h.sqlite.getTransactionCount() + 2; // chunk 1 succeeds, chunk 2 fails.
        h.sqlite.failOnTransactionNumber(nextTxNum, sqliteFull);

        const chunkedRes = await h.core.queue.runChunked({
          laneKey: 'bulk:prefetch',
          chunkSize: 2,
          items: ['i1', 'i2', 'i3', 'i4', 'i5', 'i6'],
          diskFullGuard: perRunGuard,
          writeChunk: async (tx, chunk) => {
            for (const item of chunk) {
              await tx.run(
                'INSERT INTO cache_values (key, value_json, updated_at) VALUES (?, ?, ?)',
                [item, JSON.stringify(item), '2026-12-31T00:00:00.000Z'],
              );
            }
          },
        });
        expect(chunkedRes).toEqual({
          ok: false,
          processedCount: 2,
          chunksCommitted: 1,
          stoppedReason: 'disk_full',
          error: sqliteFull,
        });
        expect(perRunGuard.isDiskFull()).toBe(true);
        expect(perRunNotifications).toEqual([sqliteFull]);
        // ctx.onDiskFull received exactly one additional notification (no double callback).
        expect(h.diskFullErrors).toEqual([enospc, sqliteFull]);

        // Another write sharing the tripped per-run guard short-circuits without touching SQLite.
        const txBeforeSkip = h.sqlite.getTransactionCount();
        const skippedRes = await h.core.queue.runTransaction(async () => 'never', {
          diskFullGuard: perRunGuard,
        });
        expect(skippedRes).toEqual({
          ok: false,
          skipped: true,
          reason: 'disk_full',
          error: sqliteFull,
        });
        expect(h.sqlite.getTransactionCount()).toBe(txBeforeSkip);

        // An independent stateless write or a fresh guard still succeeds normally.
        const independentGuard = createDiskFullGuard();
        const freshRes = await h.core.queue.runTransaction(async () => 'fresh-ok', {
          diskFullGuard: independentGuard,
        });
        expect(freshRes).toEqual({ ok: true, skipped: false, value: 'fresh-ok' });

        perRunGuard.reset();
        expect(perRunGuard.isDiskFull()).toBe(false);
      } finally {
        await h.cleanup();
      }
    });
  });

  describe('cache_values envelope & cache:<offset> local cursor helpers', () => {
    it('reads/writes disk-full-guarded JSON envelopes, rejects undefined, never falls back to invalid envelope wrappers, and honors direct AbortSignal', async () => {
      const h = await createStoreCoreTestContext();
      try {
        // Reject undefined values explicitly instead of storing `{ cachedAt }` without `data`.
        await expect(
          writeCacheValueEnvelope(h.cache, 'bad:undef', undefined as unknown),
        ).rejects.toThrow('cannot store undefined');

        // Direct write honors an already-aborted AbortSignal without touching SQLite.
        const aborted = new AbortController();
        aborted.abort();
        const abortedWrite = await writeCacheValueEnvelope(h.cache, 'aborted:key', 'v', {
          signal: aborted.signal,
        });
        expect(abortedWrite).toEqual({ ok: false, skipped: true, reason: 'aborted' });
        expect(await readCacheValue(h.cache, 'aborted:key')).toBeNull();

        // Standard envelope round-trip via StoreWriteQueue.
        const writeRes = await writeCacheValueEnvelope(
          h.cache,
          'tasks:cached:counts',
          { today: 3, upcoming: 7 },
          {
            queue: h.core.queue,
            meta: { timezone: 'America/Denver' },
            now: '2026-12-31T10:00:00.000Z',
          },
        );
        expect(writeRes).toEqual({ ok: true, skipped: false, value: undefined });

        const readEnv = await readCacheValueEnvelope<
          { readonly today: number; readonly upcoming: number },
          { readonly timezone: string }
        >(h.cache, 'tasks:cached:counts');
        expect(readEnv).toEqual({
          value: { today: 3, upcoming: 7 },
          cachedAt: '2026-12-31T10:00:00.000Z',
          meta: { timezone: 'America/Denver' },
          legacy: false,
        });
        expect(await readCacheValue(h.cache, 'tasks:cached:counts')).toEqual({
          today: 3,
          upcoming: 7,
        });

        // Failed envelope validation MUST return null rather than passing the wrapper object to validate.
        const invalidEnvelope = { data: 'not-an-object', cachedAt: '2026-12-31T00:00:00.000Z' };
        const validated = parseCacheValueEnvelope<Record<string, unknown>>(invalidEnvelope, {
          validate: (v): v is Record<string, unknown> =>
            typeof v === 'object' && v !== null && !Array.isArray(v),
        });
        expect(validated).toBeNull();

        // Legacy-unboxed raw array fallback.
        await h.cache.setValue('legacy:stages', [{ id: 'col_1', name: 'Inbox' }]);
        const legacyUnboxed = await readCacheValueEnvelope<
          readonly { readonly id: string; readonly name: string }[]
        >(h.cache, 'legacy:stages', {
          validate: (v): v is readonly { readonly id: string; readonly name: string }[] =>
            Array.isArray(v),
        });
        expect(legacyUnboxed).toEqual({
          value: [{ id: 'col_1', name: 'Inbox' }],
          cachedAt: null,
          meta: null,
          legacy: true,
        });

        // Custom pre-Spec-11 wrapper fallback (`{ items, timezone, cachedAt }`).
        await h.cache.setValue('legacy:wrapped', {
          timezone: 'UTC',
          items: ['a', 'b'],
          cachedAt: '2026-12-01T00:00:00.000Z',
        });
        const customLegacy = await readCacheValueEnvelope<
          readonly string[],
          { readonly timezone: string }
        >(h.cache, 'legacy:wrapped', {
          fromLegacy: (raw) => {
            if (raw && typeof raw === 'object' && 'items' in raw && Array.isArray(raw.items)) {
              const record = raw as {
                readonly items: readonly string[];
                readonly timezone?: string;
                readonly cachedAt?: string;
              };
              return {
                value: record.items,
                cachedAt: record.cachedAt ?? null,
                meta: record.timezone ? { timezone: record.timezone } : null,
              };
            }
            return undefined;
          },
        });
        expect(customLegacy).toEqual({
          value: ['a', 'b'],
          cachedAt: '2026-12-01T00:00:00.000Z',
          meta: { timezone: 'UTC' },
          legacy: true,
        });

        // Disk-full error on direct writeCacheValueEnvelope is contained and forwarded to onDiskFull.
        const diskFullErr = Object.assign(new Error('SQLITE_FULL'), { errcode: 13 });
        h.sqlite.failNextRun(diskFullErr);
        const directOnDiskFull = jest.fn();
        const failedEnvWrite = await writeCacheValueEnvelope(
          h.cache,
          'k_full',
          { x: 1 },
          { onDiskFull: directOnDiskFull },
        );
        expect(failedEnvWrite).toEqual({
          ok: false,
          skipped: true,
          reason: 'disk_full',
          error: diskFullErr,
        });
        expect(directOnDiskFull).toHaveBeenCalledWith(diskFullErr);

        // Delete honors AbortSignal on direct variant and removes the key cleanly when active.
        const abortedDel = await deleteCacheValue(h.cache, 'tasks:cached:counts', {
          signal: aborted.signal,
        });
        expect(abortedDel).toEqual({ ok: false, skipped: true, reason: 'aborted' });
        expect(await readCacheValue(h.cache, 'tasks:cached:counts')).not.toBeNull();

        const delRes = await deleteCacheValue(h.cache, 'tasks:cached:counts', {
          queue: h.core.queue,
        });
        expect(delRes).toEqual({ ok: true, skipped: false, value: undefined });
        expect(await readCacheValue(h.cache, 'tasks:cached:counts')).toBeNull();
      } finally {
        await h.cleanup();
      }
    });

    it('encodes, decodes, validates, and resolves cache:<offset> local pagination cursors strictly', () => {
      expect(LOCAL_CACHE_CURSOR_PREFIX).toBe('cache:');

      expect(encodeLocalCacheCursor(0)).toBe('cache:0');
      expect(encodeLocalCacheCursor(50)).toBe('cache:50');
      expect(encodeLocalCacheCursor(42.9)).toBe('cache:42');
      expect(encodeLocalCacheCursor(-5)).toBe('cache:0');
      expect(encodeLocalCacheCursor(Number.NaN)).toBe('cache:0');
      expect(encodeLocalCacheCursor(Number.POSITIVE_INFINITY)).toBe('cache:0');
      // Unsafe large integers must throw RangeError instead of emitting scientific notation (`cache:1e+21`).
      expect(() => encodeLocalCacheCursor(1e21)).toThrow(RangeError);
      expect(() => encodeLocalCacheCursor(Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);

      expect(isLocalCacheCursor('cache:0')).toBe(true);
      expect(isLocalCacheCursor('cache:100')).toBe(true);
      expect(isLocalCacheCursor('cache:malformed')).toBe(true); // Must never be sent to server.
      expect(isLocalCacheCursor('srv_cursor_abc')).toBe(false);
      expect(isLocalCacheCursor(null)).toBe(false);
      expect(isLocalCacheCursor(undefined)).toBe(false);

      expect(decodeLocalCacheCursor('cache:0')).toBe(0);
      expect(decodeLocalCacheCursor('cache:250')).toBe(250);
      expect(decodeLocalCacheCursor('cache:')).toBeNull();
      expect(decodeLocalCacheCursor('cache:-1')).toBeNull();
      expect(decodeLocalCacheCursor('cache:12abc')).toBeNull();
      expect(decodeLocalCacheCursor('cache:1.5')).toBeNull();
      expect(decodeLocalCacheCursor('srv_cursor_abc')).toBeNull();
      expect(decodeLocalCacheCursor(null)).toBeNull();

      expect(resolveLocalCacheOffset(undefined)).toBe(0);
      expect(resolveLocalCacheOffset('cache:75')).toBe(75);
      expect(resolveLocalCacheOffset('cache:bad')).toBe(0);
      expect(resolveLocalCacheOffset('srv_cursor_abc', 120)).toBe(120);
      expect(resolveLocalCacheOffset('srv_cursor_abc')).toBe(0);
    });
  });

  describe('ADR-0036 (Instance, User) isolation', () => {
    it('isolates queue, tombstone fences, rebuild generation, and cache_values across two (Instance, User) store bundles', async () => {
      const bundleA = await createStoreCoreTestContext({
        scope: {
          instanceUrl: 'https://alpha.example.test',
          familyId: 'fam_alpha',
          userId: 'usr_alpha',
        },
        dbFileName: 'alpha-cache.db',
      });
      const bundleB = await createStoreCoreTestContext({
        scope: {
          instanceUrl: 'https://beta.example.test',
          familyId: 'fam_beta',
          userId: 'usr_beta',
        },
        dbFileName: 'beta-cache.db',
      });

      try {
        // 1. Tombstone fences & epochs are strictly isolated.
        const tokenA = bundleA.core.fences.captureFetchToken();
        const tokenB = bundleB.core.fences.captureFetchToken();
        bundleA.core.fences.fenceEntity('tasks', { id: 'tsk_shared', ref: 'T-1' });
        bundleA.core.fences.fenceId('tasks', 'tsk_extra');

        expect(
          bundleA.core.fences.isEntityFenced('tasks', { id: 'tsk_shared', ref: 'T-1' }, tokenA),
        ).toBe(true);
        expect(
          bundleB.core.fences.isEntityFenced('tasks', { id: 'tsk_shared', ref: 'T-1' }, tokenB),
        ).toBe(false);
        expect(bundleA.core.fences.currentEpoch()).toBe(3);
        expect(bundleB.core.fences.currentEpoch()).toBe(1);

        // 2. Rebuild generation & cache_values storage are strictly isolated.
        await writeCacheValueEnvelope(bundleA.cache, 'shared:key', 'alpha-value', {
          queue: bundleA.core.queue,
        });
        await writeCacheValueEnvelope(bundleB.cache, 'shared:key', 'beta-value', {
          queue: bundleB.core.queue,
        });

        await bundleA.cache.rebuild();
        expect(bundleA.cache.getRebuildGeneration()).toBe(1);
        expect(bundleB.cache.getRebuildGeneration()).toBe(0);
        expect(await readCacheValue(bundleA.cache, 'shared:key')).toBeNull();
        expect(await readCacheValue(bundleB.cache, 'shared:key')).toBe('beta-value');

        // 3. Teardown of bundleA leaves bundleB's queue completely unaffected.
        await bundleA.runSessionTeardown();
        expect(bundleA.core.queue.isTearingDown()).toBe(true);
        expect(bundleB.core.queue.isTearingDown()).toBe(false);

        const writeB = await writeCacheValueEnvelope(bundleB.cache, 'after:teardownA', 'alive', {
          queue: bundleB.core.queue,
        });
        expect(writeB).toEqual({ ok: true, skipped: false, value: undefined });
        expect(await readCacheValue(bundleB.cache, 'after:teardownA')).toBe('alive');
      } finally {
        await bundleA.cleanup();
        await bundleB.cleanup();
      }
    });
  });
});
