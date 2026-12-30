import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWebQueryClient,
  DEFAULT_QUERY_GC_TIME_MS,
  setWorkspaceSSETokenHealthy,
} from '../routing/query-client';
import type { UserCacheStore } from './types';
import type { PreferencesData } from './warmup-types';
import {
  createWarmupScheduler,
  isConstrainedNetwork,
  MAX_WARMUP_CONCURRENCY,
  type CapabilitiesData,
  type ConnectionNavigatorLike,
  type CoreWarmupApp,
  type IdleWindowLike,
  type VisibilityDocumentLike,
  type WarmupCachePatchNotice,
  type WarmupDispatcherLike,
  type WarmupTask,
} from './warmup';

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function createManualIdleWindow() {
  let nextID = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();
  const idleQueue = new Map<number, IdleRequestCallback>();
  const timers = new Map<number, () => void>();

  const win: IdleWindowLike = {
    requestAnimationFrame(cb) {
      const id = nextID++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
    requestIdleCallback(cb) {
      const id = nextID++;
      idleQueue.set(id, cb);
      return id;
    },
    cancelIdleCallback(id) {
      idleQueue.delete(id);
    },
    setTimeout(cb: () => void) {
      const id = nextID++;
      timers.set(id, cb);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(id) {
      timers.delete(id as unknown as number);
    },
  };

  return {
    win,
    rafCount: () => rafQueue.size,
    idleCount: () => idleQueue.size,
    flushFrame() {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(16);
    },
    flushIdle() {
      const entries = [...idleQueue.entries()];
      idleQueue.clear();
      for (const [, cb] of entries) {
        cb({ didTimeout: false, timeRemaining: () => 50 });
      }
    },
    async drainAll(maxTurns = 40) {
      for (let i = 0; i < maxTurns; i += 1) {
        const hadWork = rafQueue.size > 0 || idleQueue.size > 0 || timers.size > 0;
        this.flushFrame();
        this.flushIdle();
        const ts = [...timers.entries()];
        timers.clear();
        for (const [, cb] of ts) cb();
        await flushMicrotasks();
        if (!hadWork && rafQueue.size === 0 && idleQueue.size === 0 && timers.size === 0) break;
      }
    },
  };
}

describe('Web priority background warm-up scheduler', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('lets the active App win frame 1, then runs in strict priority order (active metadata -> other metadata -> active bodies -> other bodies)', async () => {
    const qc = new QueryClient();
    const env = createManualIdleWindow();
    const executionOrder: string[] = [];

    const tasks: WarmupTask[] = [
      {
        id: 'drive:body',
        app: 'drive',
        kind: 'body',
        order: 0,
        run: async () => {
          executionOrder.push('drive:body');
        },
      },
      {
        id: 'tasks:body',
        app: 'tasks',
        kind: 'body',
        order: 0,
        run: async () => {
          executionOrder.push('tasks:body');
        },
      },
      {
        id: 'mail:meta:1',
        app: 'mail',
        kind: 'metadata',
        order: 1,
        run: async () => {
          executionOrder.push('mail:meta:1');
        },
      },
      {
        id: 'tasks:meta:0',
        app: 'tasks',
        kind: 'metadata',
        order: 0,
        run: async () => {
          executionOrder.push('tasks:meta:0');
        },
      },
      {
        id: 'tasks:meta:1',
        app: 'tasks',
        kind: 'metadata',
        order: 1,
        run: async () => {
          executionOrder.push('tasks:meta:1');
        },
      },
      {
        id: 'calendar:meta:0',
        app: 'calendar',
        kind: 'metadata',
        order: 0,
        run: async () => {
          executionOrder.push('calendar:meta:0');
        },
      },
      {
        id: 'mail:meta:0',
        app: 'mail',
        kind: 'metadata',
        order: 0,
        run: async () => {
          executionOrder.push('mail:meta:0');
        },
      },
      {
        id: 'notes:body',
        app: 'notes',
        kind: 'body',
        order: 0,
        run: async () => {
          executionOrder.push('notes:body');
        },
      },
    ];

    const scheduler = createWarmupScheduler({
      userID: 'usr_1',
      queryClient: qc,
      activeApp: 'tasks',
      maxConcurrency: 1,
      window: env.win,
      navigator: { connection: { saveData: false, effectiveType: '4g' } },
      initialTasks: tasks,
    });
    cleanups.push(() => scheduler.stop());

    scheduler.start();

    // Frame 1 has NOT completed yet: zero background warm-up work may start!
    expect(executionOrder).toEqual([]);
    expect(env.rafCount()).toBe(1);
    expect(env.idleCount()).toBe(0);

    // After first paint (rAF), work waits for an idle slot.
    env.flushFrame();
    expect(executionOrder).toEqual([]);
    expect(env.idleCount()).toBe(1);

    await env.drainAll();
    await scheduler.whenIdle();

    expect(executionOrder).toEqual([
      // Tier 0: active App ('tasks') metadata in order
      'tasks:meta:0',
      'tasks:meta:1',
      // Tier 1: other Apps metadata in canonical order (mail -> calendar)
      'mail:meta:0',
      'mail:meta:1',
      'calendar:meta:0',
      // Tier 2: active App ('tasks') bodies
      'tasks:body',
      // Tier 3: other Apps bodies in canonical order (notes -> drive)
      'notes:body',
      'drive:body',
    ]);
  });

  it('enforces a hard cap of 2 concurrent requests across tasks and clamps higher maxConcurrency values', async () => {
    const qc = new QueryClient();
    const env = createManualIdleWindow();

    let inFlight = 0;
    let peakInFlight = 0;
    const barriers: Deferred[] = [];

    const tasks: WarmupTask[] = Array.from({ length: 6 }, (_, i) => ({
      id: `mail:req:${i}`,
      app: 'mail' as CoreWarmupApp,
      kind: 'metadata',
      order: i,
      run: async (ctx) => {
        await ctx.runRequest(async (signal) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          const gate = deferred();
          barriers.push(gate);
          signal.addEventListener(
            'abort',
            () => gate.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            { once: true },
          );
          try {
            await gate.promise;
          } finally {
            inFlight -= 1;
          }
        });
      },
    }));

    // Request maxConcurrency: 10 — scheduler must still clamp hard to MAX_WARMUP_CONCURRENCY (2).
    const scheduler = createWarmupScheduler({
      userID: 'usr_1',
      queryClient: qc,
      activeApp: 'mail',
      maxConcurrency: 10,
      window: env.win,
      navigator: { connection: { saveData: false, effectiveType: '4g' } },
      initialTasks: tasks,
    });
    cleanups.push(() => scheduler.stop());

    scheduler.start();
    env.flushFrame();
    env.flushIdle();
    await flushMicrotasks();

    expect(MAX_WARMUP_CONCURRENCY).toBe(2);
    expect(inFlight).toBe(2);
    expect(peakInFlight).toBe(2);
    expect(barriers).toHaveLength(2);

    // Resolve one by one and pump idle slots, ensuring peak concurrency never exceeds 2.
    while (barriers.length > 0) {
      const next = barriers.shift()!;
      next.resolve();
      await flushMicrotasks();
      env.flushIdle();
      await flushMicrotasks();
      expect(peakInFlight).toBeLessThanOrEqual(2);
    }

    await scheduler.whenIdle();
    expect(peakInFlight).toBe(2);
    expect(scheduler.getStats().completedCount).toBe(6);
  });

  it('aborts in-flight background fetches immediately on navigation, re-queues interrupted work, and promotes the new active App', async () => {
    const qc = new QueryClient();
    const env = createManualIdleWindow();

    const started: string[] = [];
    const aborted: string[] = [];
    const completed: string[] = [];
    const firstAttemptGates = new Map<string, Deferred>();

    const makeGateTask = (
      id: string,
      app: CoreWarmupApp,
      order: number,
      blockFirstRun: boolean,
    ): WarmupTask => {
      let attempts = 0;
      return {
        id,
        app,
        kind: 'metadata',
        order,
        run: async (ctx) => {
          attempts += 1;
          started.push(`${id}#${attempts}`);
          await ctx.runRequest(async (signal) => {
            if (blockFirstRun && attempts === 1) {
              const gate = deferred();
              firstAttemptGates.set(id, gate);
              signal.addEventListener(
                'abort',
                () => {
                  aborted.push(id);
                  gate.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                },
                { once: true },
              );
              await gate.promise;
            }
          });
          completed.push(id);
        },
      };
    };

    const scheduler = createWarmupScheduler({
      userID: 'usr_1',
      queryClient: qc,
      activeApp: 'mail',
      maxConcurrency: 2,
      window: env.win,
      navigator: { connection: { saveData: false, effectiveType: '4g' } },
      initialTasks: [
        makeGateTask('mail:a', 'mail', 0, true),
        makeGateTask('mail:b', 'mail', 1, true),
        makeGateTask('notes:urgent', 'notes', 0, false),
      ],
    });
    cleanups.push(() => scheduler.stop());

    scheduler.start();
    env.flushFrame();
    env.flushIdle();
    await flushMicrotasks();

    expect(started).toEqual(['mail:a#1', 'mail:b#1']);
    expect(aborted).toEqual([]);

    // Navigate to Notes mid-fetch! Both in-flight mail requests must abort synchronously.
    scheduler.notifyNavigation('notes');
    expect(aborted.sort()).toEqual(['mail:a', 'mail:b']);

    await flushMicrotasks();
    // Interrupted tasks must NOT be marked completed; scheduler must yield frame 1 to Notes.
    expect(completed).toEqual([]);
    expect(env.rafCount()).toBe(1);
    expect(env.idleCount()).toBe(0);

    // After Notes finishes frame 1 and idle opens, 'notes:urgent' runs first,
    // and the previously interrupted mail tasks resume and complete cleanly.
    await env.drainAll();
    await scheduler.whenIdle();

    expect(completed[0]).toBe('notes:urgent');
    expect(completed.sort()).toEqual(['mail:a', 'mail:b', 'notes:urgent']);
  });

  it('skips heavy body prewarming on saveData, 2g, and slow-2g while still warming lightweight metadata, and resumes bodies when network upgrades', async () => {
    expect(isConstrainedNetwork({ connection: { saveData: true, effectiveType: '4g' } })).toBe(
      true,
    );
    expect(isConstrainedNetwork({ connection: { saveData: false, effectiveType: '2g' } })).toBe(
      true,
    );
    expect(
      isConstrainedNetwork({ connection: { saveData: false, effectiveType: 'slow-2g' } }),
    ).toBe(true);
    expect(isConstrainedNetwork({ connection: { saveData: false, effectiveType: '3g' } })).toBe(
      false,
    );
    expect(isConstrainedNetwork({ connection: { saveData: false, effectiveType: '4g' } })).toBe(
      false,
    );
    expect(isConstrainedNetwork({})).toBe(false);

    for (const connSpec of [
      { saveData: true, effectiveType: '4g' },
      { saveData: false, effectiveType: '2g' },
      { saveData: false, effectiveType: 'slow-2g' },
    ]) {
      const qc = new QueryClient();
      const env = createManualIdleWindow();
      const ran: string[] = [];
      let currentConn = { ...connSpec };
      const connListeners = new Set<() => void>();

      const nav: ConnectionNavigatorLike = {
        get connection() {
          return {
            ...currentConn,
            addEventListener: (_type: 'change', fn: () => void) => connListeners.add(fn),
            removeEventListener: (_type: 'change', fn: () => void) => connListeners.delete(fn),
          };
        },
      };

      const scheduler = createWarmupScheduler({
        userID: 'usr_1',
        queryClient: qc,
        activeApp: 'mail',
        window: env.win,
        navigator: nav,
        initialTasks: [
          {
            id: 'mail:meta',
            app: 'mail',
            kind: 'metadata',
            order: 0,
            run: async () => {
              ran.push('mail:meta');
            },
          },
          {
            id: 'notes:meta',
            app: 'notes',
            kind: 'metadata',
            order: 0,
            run: async () => {
              ran.push('notes:meta');
            },
          },
          {
            id: 'mail:body',
            app: 'mail',
            kind: 'body',
            order: 0,
            run: async () => {
              ran.push('mail:body');
            },
          },
          {
            id: 'notes:body',
            app: 'notes',
            kind: 'body',
            order: 0,
            run: async () => {
              ran.push('notes:body');
            },
          },
        ],
      });
      cleanups.push(() => scheduler.stop());

      scheduler.start();
      await env.drainAll();
      await scheduler.whenIdle();

      expect(ran).toEqual(['mail:meta', 'notes:meta']);
      expect(scheduler.getStats().skippedBodyCount).toBe(2);

      // Upgrading connection to 4g + saveData=false resumes deferred body tasks.
      currentConn = { saveData: false, effectiveType: '4g' };
      for (const fn of connListeners) fn();
      await env.drainAll();
      await scheduler.whenIdle();

      expect(ran).toEqual(['mail:meta', 'notes:meta', 'mail:body', 'notes:body']);
      expect(scheduler.getStats().skippedBodyCount).toBe(0);
    }
  });

  it('runs only in the leader tab, aborts immediately on demotion, and broadcasts warmed query hashes to followers', async () => {
    const qc = new QueryClient();
    const env = createManualIdleWindow();
    let leader = false;
    const roleListeners = new Set<() => void>();
    const broadcasts: WarmupCachePatchNotice[] = [];

    const dispatcher: WarmupDispatcherLike = {
      isLeader: () => leader,
      subscribeRole: (fn) => {
        roleListeners.add(fn);
        return () => {
          roleListeners.delete(fn);
        };
      },
      broadcastCachePatch: (patch) => broadcasts.push(patch),
    };

    const setLeader = (next: boolean) => {
      leader = next;
      for (const fn of roleListeners) fn();
    };

    const ran: string[] = [];
    const gate = deferred();
    const aborted = vi.fn();
    let attempts = 0;

    const scheduler = createWarmupScheduler({
      userID: 'usr_1',
      queryClient: qc,
      activeApp: 'mail',
      dispatcher,
      window: env.win,
      navigator: { connection: { saveData: false, effectiveType: '4g' } },
      initialTasks: [
        {
          id: 'mail:slow',
          app: 'mail',
          kind: 'metadata',
          order: 0,
          run: async (ctx) => {
            attempts += 1;
            ran.push(`mail:slow#${attempts}`);
            if (attempts === 1) {
              await ctx.runRequest(async (signal) => {
                signal.addEventListener(
                  'abort',
                  () => {
                    aborted();
                    gate.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                  },
                  { once: true },
                );
                await gate.promise;
              });
            }
            ctx.noteWarmedQueryKey('mail', ['mail', 'usr_1', 'folders']);
          },
        },
      ],
    });
    cleanups.push(() => scheduler.stop());

    // Starts as follower: zero tasks execute.
    scheduler.start();
    await env.drainAll();
    expect(ran).toEqual([]);

    // Promoted to leader: task starts.
    setLeader(true);
    env.flushFrame();
    env.flushIdle();
    await flushMicrotasks();
    expect(ran).toEqual(['mail:slow#1']);

    // Demoted back to follower: aborts immediately!
    setLeader(false);
    expect(aborted).toHaveBeenCalledTimes(1);
    await flushMicrotasks();
    expect(broadcasts).toEqual([]);

    // Re-promoted to leader: resumes, completes, and broadcasts warmed queryHash.
    setLeader(true);
    await env.drainAll();
    await scheduler.whenIdle();

    expect(ran).toEqual(['mail:slow#1', 'mail:slow#2']);
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]?.kind).toBe('warmup');
    expect(broadcasts[0]?.app).toBe('mail');
    expect(broadcasts[0]?.queryHashes?.length).toBe(1);
  });

  it('respects Workspace feature capability flags when skipping disabled Apps', async () => {
    const qc = new QueryClient();
    const env = createManualIdleWindow();
    const ran: string[] = [];

    const caps = {
      features: {
        mail: false,
        calendar: true,
        contacts: true,
        drive: false,
      },
      capabilities: [],
    } as unknown as CapabilitiesData;

    const scheduler = createWarmupScheduler({
      userID: 'usr_1',
      queryClient: qc,
      activeApp: 'calendar',
      getCapabilities: () => caps,
      window: env.win,
      navigator: { connection: { saveData: false, effectiveType: '4g' } },
      initialTasks: [
        {
          id: 'mail:m',
          app: 'mail',
          kind: 'metadata',
          order: 0,
          run: async () => {
            ran.push('mail');
          },
        },
        {
          id: 'cal:m',
          app: 'calendar',
          kind: 'metadata',
          order: 0,
          run: async () => {
            ran.push('calendar');
          },
        },
        {
          id: 'con:m',
          app: 'contacts',
          kind: 'metadata',
          order: 0,
          run: async () => {
            ran.push('contacts');
          },
        },
        {
          id: 'tsk:m',
          app: 'tasks',
          kind: 'metadata',
          order: 0,
          run: async () => {
            ran.push('tasks');
          },
        },
        {
          id: 'drv:m',
          app: 'drive',
          kind: 'metadata',
          order: 0,
          run: async () => {
            ran.push('drive');
          },
        },
        {
          id: 'nts:m',
          app: 'notes',
          kind: 'metadata',
          order: 0,
          run: async () => {
            ran.push('notes');
          },
        },
      ],
    });
    cleanups.push(() => scheduler.stop());

    scheduler.start();
    await env.drainAll();
    await scheduler.whenIdle();

    expect(ran).toEqual(['calendar', 'contacts', 'tasks']);
  });

  it('resumes interrupted tasks cleanly when navigation occurs while pending is empty and only in-flight tasks remain (Finding #1)', async () => {
    const qc = new QueryClient();
    const env = createManualIdleWindow();
    let attempts = 0;
    const completed: string[] = [];

    const scheduler = createWarmupScheduler({
      userID: 'usr_1',
      queryClient: qc,
      activeApp: 'mail',
      maxConcurrency: 2,
      window: env.win,
      navigator: { connection: { saveData: false, effectiveType: '4g' } },
      initialTasks: [
        {
          id: 'mail:only-task',
          app: 'mail',
          kind: 'metadata',
          order: 0,
          run: async (ctx) => {
            attempts += 1;
            const currentAttempt = attempts;
            await ctx.runRequest(async (signal) => {
              if (currentAttempt === 1) {
                const gate = deferred();
                signal.addEventListener(
                  'abort',
                  () => gate.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
                  { once: true },
                );
                await gate.promise;
              }
            });
            completed.push('mail:only-task');
          },
        },
      ],
    });
    cleanups.push(() => scheduler.stop());

    scheduler.start();
    env.flushFrame();
    env.flushIdle();
    await flushMicrotasks();

    // Only task is in flight; `pending` is empty.
    expect(scheduler.getStats().pendingCount).toBe(0);
    expect(scheduler.getStats().inFlightTasks).toBe(1);

    // Navigate while pending is empty: task must be moved back to pending BEFORE rescheduling!
    scheduler.notifyNavigation('notes');
    expect(scheduler.getStats().pendingCount).toBe(1);
    expect(env.rafCount()).toBe(1);

    await env.drainAll();
    await scheduler.whenIdle();

    expect(attempts).toBe(2);
    expect(completed).toEqual(['mail:only-task']);
  });

  it('retains warmed unmounted queries past TanStack Query default 5-minute gcTime (Finding #2)', () => {
    const qc = createWebQueryClient();
    const sseToken = Symbol('gc-test');
    setWorkspaceSSETokenHealthy(sseToken, true);
    cleanups.push(() => {
      setWorkspaceSSETokenHealthy(sseToken, false);
      qc.clear();
    });

    expect(DEFAULT_QUERY_GC_TIME_MS).toBeGreaterThanOrEqual(30 * 60_000);
    expect(qc.getDefaultOptions().queries?.gcTime).toBe(DEFAULT_QUERY_GC_TIME_MS);
  });

  it('discards stale warm-up responses when an SSE invalidation or higher sync_seq arrives mid-fetch (Finding #3)', async () => {
    const qc = new QueryClient();
    const env = createManualIdleWindow();
    const key = ['notes', 'usr_1', 'note', 'note_1'] as const;
    qc.setQueryData(key, { id: 'note_1', content: 'old' });

    const fetchGate = deferred();
    let committed = true;

    const scheduler = createWarmupScheduler({
      userID: 'usr_1',
      queryClient: qc,
      activeApp: 'notes',
      window: env.win,
      navigator: { connection: { saveData: false, effectiveType: '4g' } },
      initialTasks: [
        {
          id: 'notes:stale-check',
          app: 'notes',
          kind: 'body',
          order: 0,
          run: async (ctx) => {
            await ctx.runRequest(async () => {
              await fetchGate.promise;
            });
            committed = ctx.commitQueryData(
              'notes',
              key,
              { id: 'note_1', content: 'stale-response' },
              { responseSeq: 10n },
            );
          },
        },
      ],
    });
    cleanups.push(() => scheduler.stop());

    scheduler.start();
    env.flushFrame();
    env.flushIdle();
    await flushMicrotasks();

    // Live SSE invalidates the query while the warm-up fetch is in flight!
    await qc.invalidateQueries({ queryKey: key, refetchType: 'none' });
    fetchGate.resolve();
    await env.drainAll();
    await scheduler.whenIdle();

    expect(committed).toBe(false);
    expect(qc.getQueryData(key)).toEqual({ id: 'note_1', content: 'old' });
    expect(qc.getQueryCache().find({ queryKey: key, exact: true })?.state.isInvalidated).toBe(true);
  });

  it('awaits store.flush() before broadcasting warmup patches to follower tabs (Finding #4)', async () => {
    const qc = new QueryClient();
    const env = createManualIdleWindow();
    const flushGate = deferred();
    const broadcasts: WarmupCachePatchNotice[] = [];

    const mockStore = {
      userID: 'usr_1',
      isDisabled: () => false,
      getStats: () => ({ syncSeq: undefined }),
      flush: vi.fn(() => flushGate.promise),
    } as unknown as UserCacheStore;

    const dispatcher: WarmupDispatcherLike = {
      isLeader: () => true,
      subscribeRole: () => () => {},
      broadcastCachePatch: (patch) => broadcasts.push(patch),
    };

    const scheduler = createWarmupScheduler({
      userID: 'usr_1',
      queryClient: qc,
      activeApp: 'tasks',
      dispatcher,
      getStore: () => mockStore,
      window: env.win,
      navigator: { connection: { saveData: false, effectiveType: '4g' } },
      initialTasks: [
        {
          id: 'tasks:flush-test',
          app: 'tasks',
          kind: 'metadata',
          order: 0,
          run: async (ctx) => {
            ctx.commitQueryData('tasks', ['tasks', 'usr_1', 'tags'], []);
          },
        },
      ],
    });
    cleanups.push(() => scheduler.stop());

    scheduler.start();
    await env.drainAll();

    // Store flush has started, but broadcast MUST NOT fire until flush resolves!
    expect(mockStore.flush).toHaveBeenCalledTimes(1);
    expect(broadcasts).toEqual([]);

    flushGate.resolve();
    await scheduler.whenIdle();

    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]?.kind).toBe('warmup');
    expect(broadcasts[0]?.app).toBe('tasks');
  });

  it('starts warming in a hidden leader tab without blocking on requestAnimationFrame (Finding #9)', async () => {
    const qc = new QueryClient();
    const env = createManualIdleWindow();
    const ran: string[] = [];
    const hiddenDoc: VisibilityDocumentLike = { hidden: true };

    const scheduler = createWarmupScheduler({
      userID: 'usr_1',
      queryClient: qc,
      activeApp: 'mail',
      window: env.win,
      document: hiddenDoc,
      navigator: { connection: { saveData: false, effectiveType: '4g' } },
      initialTasks: [
        {
          id: 'mail:hidden',
          app: 'mail',
          kind: 'metadata',
          order: 0,
          run: async () => {
            ran.push('mail:hidden');
          },
        },
      ],
    });
    cleanups.push(() => scheduler.stop());

    scheduler.start();
    // Must schedule via timer, NOT paused requestAnimationFrame.
    expect(env.rafCount()).toBe(0);
    await env.drainAll();
    await scheduler.whenIdle();
    expect(ran).toEqual(['mail:hidden']);
  });

  it('retries transient task failures before giving up and stops running body tasks on live switch to saveData (Findings #7 & #13)', async () => {
    const qc = new QueryClient();
    const env = createManualIdleWindow();
    let flakyAttempts = 0;
    let bodyAttempts = 0;
    const bodyAborted = vi.fn();
    let saveData = false;
    const connListeners = new Set<() => void>();

    const nav: ConnectionNavigatorLike = {
      get connection() {
        return {
          saveData,
          effectiveType: '4g',
          addEventListener: (_type: 'change', fn: () => void) => connListeners.add(fn),
          removeEventListener: (_type: 'change', fn: () => void) => connListeners.delete(fn),
        };
      },
    };

    const scheduler = createWarmupScheduler({
      userID: 'usr_1',
      queryClient: qc,
      activeApp: 'mail',
      window: env.win,
      navigator: nav,
      initialTasks: [
        {
          id: 'mail:flaky',
          app: 'mail',
          kind: 'metadata',
          order: 0,
          run: async () => {
            flakyAttempts += 1;
            if (flakyAttempts === 1) throw new Error('503 temporary');
          },
        },
        {
          id: 'mail:heavy-body',
          app: 'mail',
          kind: 'body',
          order: 0,
          run: async (ctx) => {
            bodyAttempts += 1;
            await ctx.runRequest(async (signal) => {
              const gate = deferred();
              signal.addEventListener(
                'abort',
                () => {
                  bodyAborted();
                  gate.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                },
                { once: true },
              );
              await gate.promise;
            });
          },
        },
      ],
    });
    cleanups.push(() => scheduler.stop());

    scheduler.start();
    await env.drainAll();

    // Flaky metadata succeeded on retry #2, and heavy body started.
    expect(flakyAttempts).toBe(2);
    expect(bodyAttempts).toBe(1);

    // Live switch to saveData=true aborts the in-flight body task immediately!
    saveData = true;
    for (const fn of connListeners) fn();
    await env.drainAll();
    await scheduler.whenIdle();

    expect(bodyAborted).toHaveBeenCalledTimes(1);
    expect(scheduler.getStats().skippedBodyCount).toBe(1);
  });

  it('waits for capabilities and preferences on cold load even when getCapabilities and getPreferences getters are provided', async () => {
    const qc = new QueryClient();
    const env = createManualIdleWindow();
    const capsGate = deferred<CapabilitiesData>();
    const prefsGate = deferred<PreferencesData>();
    const ran: string[] = [];

    let latestCaps: CapabilitiesData | undefined;
    let latestPrefs: PreferencesData | undefined;

    // Simulate WorkspaceChrome's in-flight capabilities/preferences queries before they resolve.
    const capsQuery = qc.fetchQuery({
      queryKey: ['capabilities', 'usr_cold_meta'],
      queryFn: () => capsGate.promise,
    });
    const prefsQuery = qc.fetchQuery({
      queryKey: ['settings', 'preferences', 'usr_cold_meta'],
      queryFn: () => prefsGate.promise,
    });

    const fetchCapsSpy = vi.fn(async () => ({}) as CapabilitiesData);
    const fetchPrefsSpy = vi.fn(async () => ({}) as PreferencesData);

    const scheduler = createWarmupScheduler({
      userID: 'usr_cold_meta',
      queryClient: qc,
      activeApp: 'calendar',
      getCapabilities: () => latestCaps,
      getPreferences: () => latestPrefs,
      fetchCapabilities: fetchCapsSpy,
      fetchPreferences: fetchPrefsSpy,
      window: env.win,
      navigator: { connection: { saveData: false, effectiveType: '4g' } },
      initialTasks: [
        {
          id: 'mail:disabled',
          app: 'mail',
          kind: 'metadata',
          order: 0,
          run: async () => {
            ran.push('mail');
          },
        },
        {
          id: 'cal:enabled',
          app: 'calendar',
          kind: 'metadata',
          order: 0,
          run: async (ctx) => {
            ran.push(`calendar:${ctx.getPreferences()?.calendar_timezone ?? 'missing'}`);
          },
        },
      ],
    });
    cleanups.push(() => scheduler.stop());

    scheduler.start();
    await env.drainAll();

    // Neither task may run before capabilities and preferences resolve!
    expect(ran).toEqual([]);
    expect(fetchCapsSpy).not.toHaveBeenCalled();
    expect(fetchPrefsSpy).not.toHaveBeenCalled();

    latestCaps = {
      features: { mail: false, calendar: true },
      capabilities: [],
    } as unknown as CapabilitiesData;
    latestPrefs = {
      calendar_timezone: 'America/Los_Angeles',
    } as unknown as PreferencesData;
    capsGate.resolve(latestCaps);
    prefsGate.resolve(latestPrefs);
    await Promise.all([capsQuery, prefsQuery]);

    await env.drainAll();
    await scheduler.whenIdle();

    // Mail was skipped as disabled and Calendar saw the resolved timezone preference.
    expect(ran).toEqual(['calendar:America/Los_Angeles']);
    expect(fetchCapsSpy).not.toHaveBeenCalled();
    expect(fetchPrefsSpy).not.toHaveBeenCalled();
  });
});
