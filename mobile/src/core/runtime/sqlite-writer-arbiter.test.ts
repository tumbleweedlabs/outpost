import { BACKGROUND_TASK_RESULT } from '../../queue/background-mail-send';
import type { PushNewMailWakePayload } from '../../queue/background-refresh';
import {
  classifyWakePassKind,
  createSqliteWriterArbiter,
  type BackgroundWakeArbiterHandlers,
} from './sqlite-writer-arbiter';
import {
  createDeferred,
  createFakeSyncClock,
  createTestRuntimePorts,
  flushMicrotasks,
} from './test-harness';

function makePushWake(reference: string): PushNewMailWakePayload {
  return {
    reference,
    collapseId: null,
    eventType: 'mail',
  };
}

describe('SqliteWriterArbiter', () => {
  describe('classifyWakePassKind', () => {
    it('maps periodic triggers, full processing triggers, and push wakes deterministically', () => {
      expect(classifyWakePassKind({ trigger: 'app_refresh' })).toBe('periodic_short');
      expect(classifyWakePassKind({ trigger: 'periodic' })).toBe('periodic_short');
      expect(classifyWakePassKind({ trigger: 'processing' })).toBe('periodic_full');
      expect(classifyWakePassKind({ trigger: 'unknown' })).toBe('periodic_full');
      expect(classifyWakePassKind({ trigger: 'push_new_mail' })).toBe('push_new_mail');
      expect(
        classifyWakePassKind({
          trigger: 'app_refresh',
          pushWake: makePushWake('msg-1'),
        }),
      ).toBe('push_new_mail');
    });
  });

  describe('foreground deferral (ADR-0036)', () => {
    it('defers immediately while foregrounded during cold boot or storage_error without opening SQLite', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: true });
      const runColdHeadless = jest.fn();
      const onDeferToForeground = jest.fn();

      const result = await arbiter.runBackgroundWake(
        { trigger: 'app_refresh' },
        { runColdHeadless, onDeferToForeground },
      );

      expect(result).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Success,
        outcome: 'deferred_to_foreground',
      });
      expect(runColdHeadless).not.toHaveBeenCalled();
      expect(onDeferToForeground).toHaveBeenCalledTimes(1);
    });

    it('nudges live session onDeferToForeground and swallows best-effort deferral errors', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: true });
      const liveRunWake = jest.fn();
      const liveDefer = jest.fn(async () => {
        throw new Error('sync engine unavailable');
      });
      const unregister = arbiter.registerLiveSession({
        runWake: liveRunWake,
        onDeferToForeground: liveDefer,
      });

      const runColdHeadless = jest.fn();
      const result = await arbiter.runBackgroundWake(
        { trigger: 'processing' },
        { runColdHeadless },
      );

      expect(result).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Success,
        outcome: 'deferred_to_foreground',
      });
      expect(liveDefer).toHaveBeenCalledTimes(1);
      expect(liveRunWake).not.toHaveBeenCalled();
      expect(runColdHeadless).not.toHaveBeenCalled();

      unregister();
    });
  });

  describe('backgrounded live-session reuse', () => {
    it('reuses the open live session while backgrounded and lets teardown await in-flight reuse', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      const wakeStarted = createDeferred();
      const allowWakeFinish = createDeferred();
      const runColdHeadless = jest.fn();

      const unregister = arbiter.registerLiveSession({
        runWake: async (ctx) => {
          expect(ctx.passKind).toBe('periodic_short');
          expect(ctx.isForeground()).toBe(false);
          wakeStarted.resolve();
          await allowWakeFinish.promise;
          return {
            resultCode: BACKGROUND_TASK_RESULT.Success,
            outcome: 'completed',
          };
        },
      });

      const wakePromise = arbiter.runBackgroundWake(
        { trigger: 'app_refresh' },
        { runColdHeadless },
      );
      await wakeStarted.promise;

      let teardownIdleResolved = false;
      const idleWait = arbiter.waitForLiveSessionWakeIdle().then(() => {
        teardownIdleResolved = true;
      });
      await flushMicrotasks();
      expect(teardownIdleResolved).toBe(false);

      allowWakeFinish.resolve();
      const result = await wakePromise;
      await idleWait;

      expect(teardownIdleResolved).toBe(true);
      expect(result).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Success,
        outcome: 'completed',
      });
      expect(runColdHeadless).not.toHaveBeenCalled();

      // After live session unregisters, cold headless path runs again.
      unregister();
      runColdHeadless.mockResolvedValueOnce({
        resultCode: BACKGROUND_TASK_RESULT.Success,
        outcome: 'completed',
      });
      const coldResult = await arbiter.runBackgroundWake(
        { trigger: 'app_refresh' },
        { runColdHeadless },
      );
      expect(coldResult.outcome).toBe('completed');
      expect(runColdHeadless).toHaveBeenCalledTimes(1);
    });
  });

  describe('cold single-writer lease serialization', () => {
    it('prevents cold headless SQLite open while foreground storage open gate is held', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      const releaseOpen = await arbiter.acquireForegroundStorageOpen();
      expect(arbiter.isLiveStorageOpening()).toBe(true);

      const runColdHeadless = jest.fn();
      const deferredResult = await arbiter.runBackgroundWake(
        { trigger: 'app_refresh' },
        { runColdHeadless },
      );

      expect(deferredResult).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Success,
        outcome: 'deferred_to_foreground',
      });
      expect(runColdHeadless).not.toHaveBeenCalled();

      releaseOpen();
      expect(arbiter.isLiveStorageOpening()).toBe(false);
    });

    it('serializes non-coalescing cold wakes and releases the lease even on unhandled errors', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      let activeColdCount = 0;
      let maxObservedConcurrent = 0;
      const firstStarted = createDeferred();
      const releaseFirst = createDeferred();
      const order: string[] = [];

      const handlers: BackgroundWakeArbiterHandlers = {
        runColdHeadless: async (ctx) => {
          activeColdCount += 1;
          maxObservedConcurrent = Math.max(maxObservedConcurrent, activeColdCount);
          const ref = ctx.request.pushWake?.reference ?? ctx.passKind;
          order.push(`start:${ref}`);
          try {
            if (ref === 'msg-1') {
              firstStarted.resolve();
              await releaseFirst.promise;
              throw new Error('simulated sqlite crash');
            }
            return {
              resultCode: BACKGROUND_TASK_RESULT.Success,
              outcome: 'completed',
            };
          } finally {
            order.push(`end:${ref}`);
            activeColdCount -= 1;
          }
        },
      };

      const first = arbiter.runBackgroundWake(
        { trigger: 'push_new_mail', pushWake: makePushWake('msg-1') },
        handlers,
      );
      await firstStarted.promise;

      const second = arbiter.runBackgroundWake(
        { trigger: 'push_new_mail', pushWake: makePushWake('msg-2') },
        handlers,
      );
      await flushMicrotasks();
      expect(order).toEqual(['start:msg-1']);

      releaseFirst.resolve();
      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect(maxObservedConcurrent).toBe(1);
      expect(order).toEqual(['start:msg-1', 'end:msg-1', 'start:msg-2', 'end:msg-2']);
      expect(firstResult).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Failed,
        outcome: 'failed',
      });
      expect(secondResult).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Success,
        outcome: 'completed',
      });
      expect(arbiter.hasActiveColdLease()).toBe(false);
    });
  });

  describe('wake coalescing and queueing rules', () => {
    it('coalesces periodic_short onto periodic_short and periodic_full', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      const firstStarted = createDeferred();
      const releaseFirst = createDeferred();
      const executed: string[] = [];

      const handlers: BackgroundWakeArbiterHandlers = {
        runColdHeadless: async (ctx) => {
          executed.push(ctx.passKind);
          if (executed.length === 1) {
            firstStarted.resolve();
            await releaseFirst.promise;
          }
          return {
            resultCode: BACKGROUND_TASK_RESULT.Success,
            outcome: 'completed',
          };
        },
      };

      // Case A: periodic_short coalesces onto periodic_short
      const short1 = arbiter.runBackgroundWake({ trigger: 'app_refresh' }, handlers);
      await firstStarted.promise;
      const short2 = arbiter.runBackgroundWake({ trigger: 'periodic' }, handlers);
      releaseFirst.resolve();
      const [r1, r2] = await Promise.all([short1, short2]);
      expect(r1).toEqual(r2);
      expect(executed).toEqual(['periodic_short']);

      // Case B: periodic_short AND periodic_full coalesce onto in-flight periodic_full
      const fullStarted = createDeferred();
      const releaseFull = createDeferred();
      const fullExecuted: string[] = [];
      const fullHandlers: BackgroundWakeArbiterHandlers = {
        runColdHeadless: async (ctx) => {
          fullExecuted.push(ctx.passKind);
          fullStarted.resolve();
          await releaseFull.promise;
          return {
            resultCode: BACKGROUND_TASK_RESULT.Success,
            outcome: 'completed',
          };
        },
      };

      const full1 = arbiter.runBackgroundWake({ trigger: 'processing' }, fullHandlers);
      await fullStarted.promise;
      const coalescedShort = arbiter.runBackgroundWake({ trigger: 'app_refresh' }, fullHandlers);
      const coalescedFull = arbiter.runBackgroundWake({ trigger: 'processing' }, fullHandlers);
      releaseFull.resolve();

      const results = await Promise.all([full1, coalescedShort, coalescedFull]);
      expect(results).toEqual([
        { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'completed' },
        { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'completed' },
        { resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'completed' },
      ]);
      expect(fullExecuted).toEqual(['periodic_full']);
    });

    it('queues periodic_full behind periodic_short so deep charging backfills are never swallowed', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      const shortStarted = createDeferred();
      const releaseShort = createDeferred();
      const executed: string[] = [];

      const handlers: BackgroundWakeArbiterHandlers = {
        runColdHeadless: async (ctx) => {
          executed.push(ctx.passKind);
          if (ctx.passKind === 'periodic_short') {
            shortStarted.resolve();
            await releaseShort.promise;
          }
          return {
            resultCode: BACKGROUND_TASK_RESULT.Success,
            outcome: 'completed',
          };
        },
      };

      const shortWake = arbiter.runBackgroundWake({ trigger: 'app_refresh' }, handlers);
      await shortStarted.promise;
      const fullWake = arbiter.runBackgroundWake({ trigger: 'processing' }, handlers);
      // A subsequent periodic_short coalesces onto the queued periodic_full tail.
      const trailingShort = arbiter.runBackgroundWake({ trigger: 'periodic' }, handlers);
      await flushMicrotasks();
      expect(executed).toEqual(['periodic_short']);

      releaseShort.resolve();
      await Promise.all([shortWake, fullWake, trailingShort]);
      expect(executed).toEqual(['periodic_short', 'periodic_full']);
    });

    it('never coalesces push_new_mail and queues periodic wakes behind push_new_mail', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      const firstStarted = createDeferred();
      const releaseFirst = createDeferred();
      const executed: string[] = [];

      const handlers: BackgroundWakeArbiterHandlers = {
        runColdHeadless: async (ctx) => {
          const label = ctx.request.pushWake
            ? `push:${ctx.request.pushWake.reference}`
            : ctx.passKind;
          executed.push(label);
          if (executed.length === 1) {
            firstStarted.resolve();
            await releaseFirst.promise;
          }
          return {
            resultCode: BACKGROUND_TASK_RESULT.Success,
            outcome: 'completed',
          };
        },
      };

      const push1 = arbiter.runBackgroundWake(
        { trigger: 'push_new_mail', pushWake: makePushWake('msg-a') },
        handlers,
      );
      await firstStarted.promise;
      const push2 = arbiter.runBackgroundWake(
        { trigger: 'push_new_mail', pushWake: makePushWake('msg-b') },
        handlers,
      );
      const periodicBehindPush = arbiter.runBackgroundWake({ trigger: 'app_refresh' }, handlers);
      const fullBehindPeriodic = arbiter.runBackgroundWake({ trigger: 'processing' }, handlers);
      const pushAfterFull = arbiter.runBackgroundWake(
        { trigger: 'push_new_mail', pushWake: makePushWake('msg-c') },
        handlers,
      );

      releaseFirst.resolve();
      await Promise.all([
        push1,
        push2,
        periodicBehindPush,
        fullBehindPeriodic,
        pushAfterFull,
      ]);

      expect(executed).toEqual([
        'push:msg-a',
        'push:msg-b',
        'periodic_short',
        'periodic_full',
        'push:msg-c',
      ]);
    });

    it('does not coalesce a fresh periodic_short onto an already-aborted queued tail', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      const pushStarted = createDeferred();
      const releasePush = createDeferred();
      const executed: string[] = [];
      let cancelQueuedFull: (() => void) | null = null;

      const handlers: BackgroundWakeArbiterHandlers = {
        runColdHeadless: async (ctx) => {
          const label = ctx.request.pushWake
            ? `push:${ctx.request.pushWake.reference}`
            : ctx.passKind;
          executed.push(label);
          if (label === 'push:msg-1') {
            pushStarted.resolve();
            await releasePush.promise;
          }
          return {
            resultCode: BACKGROUND_TASK_RESULT.Success,
            outcome: 'completed',
          };
        },
      };

      const pushWake = arbiter.runBackgroundWake(
        { trigger: 'push_new_mail', pushWake: makePushWake('msg-1') },
        handlers,
      );
      await pushStarted.promise;

      const queuedFull = arbiter.runBackgroundWake(
        {
          trigger: 'processing',
          onRegisterExpiry: (cancel) => {
            cancelQueuedFull = cancel;
            return () => {
              cancelQueuedFull = null;
            };
          },
        },
        handlers,
      );

      // OS expires the queued periodic_full BEFORE a new periodic_short arrives.
      expect(cancelQueuedFull).not.toBeNull();
      cancelQueuedFull!();

      const freshShort = arbiter.runBackgroundWake({ trigger: 'app_refresh' }, handlers);
      releasePush.resolve();

      const [pushRes, fullRes, shortRes] = await Promise.all([pushWake, queuedFull, freshShort]);
      expect(pushRes.outcome).toBe('completed');
      expect(fullRes).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Failed,
        outcome: 'aborted',
      });
      expect(shortRes).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Success,
        outcome: 'completed',
      });
      expect(executed).toEqual(['push:msg-1', 'periodic_short']);
    });
  });

  describe('OS expiry listener attachment at queue time', () => {
    it('attaches onRegisterExpiry synchronously on enqueue and aborts queued wakes cleanly', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      const firstStarted = createDeferred();
      const releaseFirst = createDeferred();
      const events: string[] = [];

      let cancelFirst: (() => void) | null = null;
      let cancelSecond: (() => void) | null = null;
      let firstUnregistered = false;
      let secondUnregistered = false;

      const handlers: BackgroundWakeArbiterHandlers = {
        runColdHeadless: async (ctx) => {
          const ref = ctx.request.pushWake?.reference ?? ctx.passKind;
          events.push(`run:${ref}`);
          if (ref === 'msg-1') {
            firstStarted.resolve();
            await releaseFirst.promise;
          }
          return {
            resultCode: BACKGROUND_TASK_RESULT.Success,
            outcome: 'completed',
          };
        },
      };

      const first = arbiter.runBackgroundWake(
        {
          trigger: 'push_new_mail',
          pushWake: makePushWake('msg-1'),
          onRegisterExpiry: (cancel) => {
            events.push('register:msg-1');
            cancelFirst = cancel;
            return () => {
              firstUnregistered = true;
            };
          },
        },
        handlers,
      );
      await firstStarted.promise;

      const second = arbiter.runBackgroundWake(
        {
          trigger: 'push_new_mail',
          pushWake: makePushWake('msg-2'),
          onRegisterExpiry: (cancel) => {
            events.push('register:msg-2');
            cancelSecond = cancel;
            return () => {
              secondUnregistered = true;
            };
          },
        },
        handlers,
      );

      // Registered synchronously at queue time before msg-1 finishes.
      expect(events).toEqual(['register:msg-1', 'run:msg-1', 'register:msg-2']);
      expect(cancelFirst).not.toBeNull();
      expect(cancelSecond).not.toBeNull();

      // OS expires msg-2 while msg-1 is still active; msg-1 stays unaffected.
      cancelSecond!();

      const third = arbiter.runBackgroundWake(
        { trigger: 'push_new_mail', pushWake: makePushWake('msg-3') },
        handlers,
      );

      releaseFirst.resolve();
      const [r1, r2, r3] = await Promise.all([first, second, third]);

      expect(r1).toEqual({ resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'completed' });
      expect(r2).toEqual({ resultCode: BACKGROUND_TASK_RESULT.Failed, outcome: 'aborted' });
      expect(r3).toEqual({ resultCode: BACKGROUND_TASK_RESULT.Success, outcome: 'completed' });
      expect(events).toEqual(['register:msg-1', 'run:msg-1', 'register:msg-2', 'run:msg-3']);
      expect(firstUnregistered).toBe(true);
      expect(secondUnregistered).toBe(true);
    });
  });

  describe('mid-wake foreground abort and handoff', () => {
    it('aborts an active cold wake on foreground return and holds foreground storage open until lease releases', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      const coldStarted = createDeferred();
      const finishColdClose = createDeferred();
      const timeline: string[] = [];

      const handlers: BackgroundWakeArbiterHandlers = {
        runColdHeadless: async (ctx) => {
          timeline.push('cold:open');
          coldStarted.resolve();
          ctx.signal.addEventListener(
            'abort',
            () => {
              timeline.push(`cold:aborted:${ctx.getAbortReason()}`);
            },
            { once: true },
          );
          await finishColdClose.promise;
          timeline.push('cold:close');
          return {
            resultCode: BACKGROUND_TASK_RESULT.Failed,
            outcome: 'aborted',
          };
        },
      };

      const coldWake = arbiter.runBackgroundWake({ trigger: 'processing' }, handlers);
      await coldStarted.promise;

      // Queue a push wake behind the cold wake before foregrounding.
      const queuedPush = arbiter.runBackgroundWake(
        { trigger: 'push_new_mail', pushWake: makePushWake('msg-late') },
        handlers,
      );

      // App returns to foreground and begins opening foreground SQLite.
      arbiter.setForeground(true);
      expect(timeline).toEqual(['cold:open', 'cold:aborted:foreground_handoff']);

      let foregroundAcquired = false;
      const foregroundOpenPromise = arbiter.acquireForegroundStorageOpen().then((release) => {
        foregroundAcquired = true;
        timeline.push('fg:acquired');
        return release;
      });
      await flushMicrotasks();

      // Foreground MUST wait until cold wake closes SQLite and releases its lease.
      expect(foregroundAcquired).toBe(false);

      finishColdClose.resolve();
      const releaseForegroundOpen = await foregroundOpenPromise;
      const [coldResult, queuedResult] = await Promise.all([coldWake, queuedPush]);

      expect(timeline).toEqual([
        'cold:open',
        'cold:aborted:foreground_handoff',
        'cold:close',
        'fg:acquired',
      ]);
      expect(coldResult).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Failed,
        outcome: 'aborted',
      });
      expect(queuedResult).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Success,
        outcome: 'deferred_to_foreground',
      });

      releaseForegroundOpen();
    });
  });

  describe('deadlock-free headless terminal rejection lease release', () => {
    it('releases the cold SQLite lease before running post-lease wipe cleanup awaiting waitForHeadlessIdle', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      const steps: string[] = [];

      const wakeResult = await arbiter.runBackgroundWake(
        { trigger: 'app_refresh' },
        {
          runColdHeadless: async (ctx) => {
            steps.push('cold:open');
            expect(arbiter.hasActiveColdLease()).toBe(true);
            steps.push('cold:write-wipe-marker');
            steps.push('cold:cancel-reminders-and-unregister-tasks');
            ctx.reportTerminalRejection({
              event: {
                reason: 'auth_revoked',
                instanceUrl: 'https://outpost.example.com',
                familyId: 'fam-1',
              },
              afterLeaseReleased: async () => {
                steps.push(`post-lease:active=${String(arbiter.hasActiveColdLease())}`);
                // Must resolve immediately without deadlocking!
                await arbiter.waitForHeadlessIdle();
                steps.push('post-lease:deleted-sqlite-files');
              },
            });
            steps.push('cold:close-sqlite');
            return {
              resultCode: BACKGROUND_TASK_RESULT.Success,
              outcome: 'completed',
            };
          },
        },
      );

      expect(wakeResult).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Success,
        outcome: 'completed',
      });
      expect(arbiter.hasActiveColdLease()).toBe(false);
      expect(steps).toEqual([
        'cold:open',
        'cold:write-wipe-marker',
        'cold:cancel-reminders-and-unregister-tasks',
        'cold:close-sqlite',
        'post-lease:active=false',
        'post-lease:deleted-sqlite-files',
      ]);
    });

    it('keeps the arbiter healthy even if post-lease wipe cleanup rejects', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });

      const result = await arbiter.runBackgroundWake(
        { trigger: 'app_refresh' },
        {
          runColdHeadless: async (ctx) => {
            ctx.reportTerminalRejection({
              event: { reason: 'refresh_rejected' },
              afterLeaseReleased: async () => {
                await arbiter.waitForHeadlessIdle();
                throw new Error('disk busy during post-lease file delete');
              },
            });
            return {
              resultCode: BACKGROUND_TASK_RESULT.Success,
              outcome: 'completed',
            };
          },
        },
      );

      expect(result).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Success,
        outcome: 'completed',
      });
      expect(arbiter.hasActiveColdLease()).toBe(false);
      await expect(arbiter.waitForAllBackgroundWakesIdle()).resolves.toBeUndefined();
    });

    it('prevents foreground storage open from overlapping an in-progress afterLeaseReleased wipe without deadlocking waitForHeadlessIdle', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      const wipeStarted = createDeferred();
      const finishWipe = createDeferred();
      const timeline: string[] = [];

      const wakePromise = arbiter.runBackgroundWake(
        { trigger: 'app_refresh' },
        {
          runColdHeadless: async (ctx) => {
            timeline.push('cold:close-sqlite');
            ctx.reportTerminalRejection({
              event: { reason: 'auth_revoked' },
              afterLeaseReleased: async () => {
                // Must NOT deadlock against cold lease.
                await arbiter.waitForHeadlessIdle();
                timeline.push('wipe:start');
                wipeStarted.resolve();
                await finishWipe.promise;
                timeline.push('wipe:done');
              },
            });
            return {
              resultCode: BACKGROUND_TASK_RESULT.Success,
              outcome: 'completed',
            };
          },
        },
      );

      await wipeStarted.promise;

      let fgAcquired = false;
      const fgOpenPromise = arbiter.acquireForegroundStorageOpen().then((release) => {
        fgAcquired = true;
        timeline.push('fg:acquired');
        return release;
      });
      await flushMicrotasks();

      // Foreground MUST wait for the active post-lease wipe to finish deleting files.
      expect(fgAcquired).toBe(false);

      finishWipe.resolve();
      const [releaseFg, wakeRes] = await Promise.all([fgOpenPromise, wakePromise]);
      expect(wakeRes.outcome).toBe('completed');
      expect(timeline).toEqual(['cold:close-sqlite', 'wipe:start', 'wipe:done', 'fg:acquired']);
      releaseFg();
    });

    it('skips starting afterLeaseReleased when foreground is already waiting to open storage', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      const coldStarted = createDeferred();
      const allowColdFinish = createDeferred();
      const afterLeaseReleased = jest.fn();

      const wakePromise = arbiter.runBackgroundWake(
        { trigger: 'app_refresh' },
        {
          runColdHeadless: async (ctx) => {
            coldStarted.resolve();
            await allowColdFinish.promise;
            ctx.reportTerminalRejection({
              event: { reason: 'refresh_rejected' },
              afterLeaseReleased,
            });
            return {
              resultCode: BACKGROUND_TASK_RESULT.Success,
              outcome: 'completed',
            };
          },
        },
      );

      await coldStarted.promise;
      const fgOpenPromise = arbiter.acquireForegroundStorageOpen();
      await flushMicrotasks();

      allowColdFinish.resolve();
      const [releaseFg, wakeRes] = await Promise.all([fgOpenPromise, wakePromise]);
      expect(wakeRes.outcome).toBe('completed');
      expect(afterLeaseReleased).not.toHaveBeenCalled();
      releaseFg();
    });
  });

  describe('queue tail hygiene, joined-caller abort, and immediate queued expiry', () => {
    it('does not leave a dead wakeTail when onRegisterExpiry cancels synchronously during registration', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      const runColdHeadless = jest.fn(async () => ({
        resultCode: BACKGROUND_TASK_RESULT.Success,
        outcome: 'completed' as const,
      }));
      let unregistered = false;

      const abortedRes = await arbiter.runBackgroundWake(
        {
          trigger: 'app_refresh',
          onRegisterExpiry: (cancel) => {
            cancel();
            return () => {
              unregistered = true;
            };
          },
        },
        { runColdHeadless },
      );

      expect(abortedRes).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Failed,
        outcome: 'aborted',
      });
      expect(unregistered).toBe(true);
      expect(runColdHeadless).not.toHaveBeenCalled();
      expect(arbiter.hasInFlightWake()).toBe(false);
      await expect(arbiter.waitForAllBackgroundWakesIdle()).resolves.toBeUndefined();

      // Subsequent periodic wake must execute cleanly (not coalesce onto dead tail).
      const nextRes = await arbiter.runBackgroundWake(
        { trigger: 'app_refresh' },
        { runColdHeadless },
      );
      expect(nextRes.outcome).toBe('completed');
      expect(runColdHeadless).toHaveBeenCalledTimes(1);
    });

    it('clears wakeTail cleanly on synchronous live runWake throw and throwing unregisterExpiry', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      let callCount = 0;

      const unregisterLive = arbiter.registerLiveSession({
        runWake: () => {
          callCount += 1;
          if (callCount === 1) {
            throw new Error('sync live runWake boom');
          }
          return Promise.resolve({
            resultCode: BACKGROUND_TASK_RESULT.Success,
            outcome: 'completed',
          });
        },
      });

      const firstRes = await arbiter.runBackgroundWake(
        {
          trigger: 'app_refresh',
          onRegisterExpiry: () => () => {
            throw new Error('unregisterExpiry boom');
          },
        },
        { runColdHeadless: jest.fn() },
      );

      expect(firstRes).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Failed,
        outcome: 'failed',
      });
      expect(arbiter.hasInFlightWake()).toBe(false);
      await expect(arbiter.waitForAllBackgroundWakesIdle()).resolves.toBeUndefined();

      const secondRes = await arbiter.runBackgroundWake(
        { trigger: 'app_refresh' },
        { runColdHeadless: jest.fn() },
      );
      expect(secondRes).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Success,
        outcome: 'completed',
      });
      expect(callCount).toBe(2);
      unregisterLive();
    });

    it('honors a coalesced caller own expiry/signal without aborting the shared wake', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      const firstStarted = createDeferred();
      const releaseFirst = createDeferred();
      let sharedSignalAborted = false;
      let cancelJoinedExpiry: (() => void) | null = null;
      let joinedExpiryUnregistered = false;

      const handlers: BackgroundWakeArbiterHandlers = {
        runColdHeadless: async (ctx) => {
          firstStarted.resolve();
          await releaseFirst.promise;
          sharedSignalAborted = ctx.signal.aborted;
          return {
            resultCode: BACKGROUND_TASK_RESULT.Success,
            outcome: 'completed',
          };
        },
      };

      const sharedWake = arbiter.runBackgroundWake({ trigger: 'app_refresh' }, handlers);
      await firstStarted.promise;

      const joinedByExpiry = arbiter.runBackgroundWake(
        {
          trigger: 'periodic',
          onRegisterExpiry: (cancel) => {
            cancelJoinedExpiry = cancel;
            return () => {
              joinedExpiryUnregistered = true;
            };
          },
        },
        handlers,
      );

      const joinedSignalController = new AbortController();
      const joinedBySignal = arbiter.runBackgroundWake(
        {
          trigger: 'periodic',
          signal: joinedSignalController.signal,
        },
        handlers,
      );

      // Expire / abort both joined callers while shared wake is still running.
      expect(cancelJoinedExpiry).not.toBeNull();
      cancelJoinedExpiry!();
      joinedSignalController.abort();

      // Both joined callers must settle immediately without waiting for releaseFirst.
      const [expiryRes, signalRes] = await Promise.all([joinedByExpiry, joinedBySignal]);
      expect(expiryRes).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Failed,
        outcome: 'aborted',
      });
      expect(signalRes).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Failed,
        outcome: 'aborted',
      });
      expect(joinedExpiryUnregistered).toBe(true);

      // Shared wake must still be alive and complete normally.
      releaseFirst.resolve();
      const sharedRes = await sharedWake;
      expect(sharedSignalAborted).toBe(false);
      expect(sharedRes).toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Success,
        outcome: 'completed',
      });
    });

    it('settles an expired queued wake immediately without waiting for the active wake ahead of it', async () => {
      const arbiter = createSqliteWriterArbiter({ initialForeground: false });
      const firstStarted = createDeferred();
      const releaseFirst = createDeferred();
      const executed: string[] = [];
      let cancelQueued: (() => void) | null = null;
      let queuedUnregistered = false;

      const handlers: BackgroundWakeArbiterHandlers = {
        runColdHeadless: async (ctx) => {
          const label = ctx.request.pushWake?.reference ?? ctx.passKind;
          executed.push(label);
          if (label === 'msg-1') {
            firstStarted.resolve();
            await releaseFirst.promise;
          }
          return {
            resultCode: BACKGROUND_TASK_RESULT.Success,
            outcome: 'completed',
          };
        },
      };

      const firstWake = arbiter.runBackgroundWake(
        { trigger: 'push_new_mail', pushWake: makePushWake('msg-1') },
        handlers,
      );
      await firstStarted.promise;

      let queuedSettled = false;
      const queuedWake = arbiter
        .runBackgroundWake(
          {
            trigger: 'push_new_mail',
            pushWake: makePushWake('msg-2'),
            onRegisterExpiry: (cancel) => {
              cancelQueued = cancel;
              return () => {
                queuedUnregistered = true;
              };
            },
          },
          handlers,
        )
        .then((res) => {
          queuedSettled = true;
          return res;
        });

      expect(cancelQueued).not.toBeNull();
      cancelQueued!();
      await flushMicrotasks();

      // Queued wake settles immediately as aborted while msg-1 is STILL running!
      expect(queuedSettled).toBe(true);
      expect(queuedUnregistered).toBe(true);
      await expect(queuedWake).resolves.toEqual({
        resultCode: BACKGROUND_TASK_RESULT.Failed,
        outcome: 'aborted',
      });

      releaseFirst.resolve();
      const firstRes = await firstWake;
      expect(firstRes.outcome).toBe('completed');
      await arbiter.waitForAllBackgroundWakesIdle();
      expect(executed).toEqual(['msg-1']);
    });
  });

  describe('FakeSyncClock monotonicity', () => {
    it('never moves clock.now() backwards when setNow jumps past a pending timer', async () => {
      const startMs = Date.parse('2026-01-15T12:00:00.000Z');
      const syncClock = createFakeSyncClock(startMs);
      const observedSync: number[] = [];
      syncClock.setTimeout(() => {
        observedSync.push(syncClock.now());
      }, 100);

      syncClock.setNow(startMs + 500);
      syncClock.advanceBySync(50);
      expect(observedSync).toEqual([startMs + 500]);
      expect(syncClock.now()).toBe(startMs + 550);

      const asyncClock = createFakeSyncClock(startMs);
      const observedAsync: number[] = [];
      asyncClock.setTimeout(() => {
        observedAsync.push(asyncClock.now());
      }, 100);

      asyncClock.setNow(startMs + 500);
      await asyncClock.advanceBy(50);
      expect(observedAsync).toEqual([startMs + 500]);
      expect(asyncClock.now()).toBe(startMs + 550);
    });
  });

  describe('real node-sqlite-adapter single-writer handoff via test harness', () => {
    it('hands off a real SQLite database cleanly from cold headless wake to foreground open', async () => {
      const harness = await createTestRuntimePorts({ initialForeground: 'background' });
      try {
        const dbPath = `${harness.storageRoots.persistentBaseDir}/arbiter-handoff.db`;
        const arbiter = createSqliteWriterArbiter({ initialForeground: false });
        const coldOpened = createDeferred();
        const allowColdClose = createDeferred();

        const coldWake = arbiter.runBackgroundWake(
          { trigger: 'app_refresh' },
          {
            runColdHeadless: async (ctx) => {
              const db = await harness.ports.platform.sqliteDriver.open(dbPath);
              try {
                await db.exec('CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, body TEXT)');
                await db.run('INSERT INTO notes (id, body) VALUES (?, ?)', ['n1', 'from-headless']);
                coldOpened.resolve();
                await allowColdClose.promise;
                return {
                  resultCode: BACKGROUND_TASK_RESULT.Failed,
                  outcome: ctx.signal.aborted ? 'aborted' : 'completed',
                };
              } finally {
                await db.close();
              }
            },
          },
        );

        await coldOpened.promise;
        arbiter.setForeground(true);

        const fgOpenPromise = arbiter.acquireForegroundStorageOpen();
        allowColdClose.resolve();

        const [releaseFgOpen, coldResult] = await Promise.all([fgOpenPromise, coldWake]);
        expect(coldResult.outcome).toBe('aborted');

        const fgDb = await harness.ports.platform.sqliteDriver.open(dbPath);
        try {
          const row = await fgDb.getFirst<{ body: string }>('SELECT body FROM notes WHERE id = ?', [
            'n1',
          ]);
          expect(row?.body).toBe('from-headless');
        } finally {
          await fgDb.close();
          releaseFgOpen();
        }
      } finally {
        await harness.cleanup();
      }
    });
  });
});
