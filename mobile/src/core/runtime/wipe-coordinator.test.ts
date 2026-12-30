import type { TerminalWipeEvent } from '../contracts';
import { createTerminalWipeCoordinator } from './wipe-coordinator';

describe('createTerminalWipeCoordinator', () => {
  it('runs participants in stage order (credentials -> storage -> cache -> cleanup), FIFO within stage, then root callback', async () => {
    const events: string[] = [];
    const coordinator = createTerminalWipeCoordinator({
      onTerminalWipe: async (event) => {
        events.push(`root:${event.reason}`);
      },
    });

    coordinator.registerParticipant(
      'cleanup',
      async (event) => {
        events.push(`cleanup:${event.reason}`);
      },
      { stage: 'cleanup' },
    );
    coordinator.registerParticipant(
      'cache',
      async (event) => {
        events.push(`cache:${event.reason}`);
      },
      { stage: 'cache' },
    );
    coordinator.registerParticipant('storage-default-1', async (event) => {
      events.push(`storage-1:${event.reason}`);
    });
    coordinator.registerParticipant(
      'storage-2',
      async (event) => {
        events.push(`storage-2:${event.reason}`);
      },
      { stage: 'storage' },
    );
    coordinator.registerParticipant(
      'credentials',
      async (event) => {
        events.push(`credentials:${event.reason}`);
      },
      { stage: 'credentials' },
    );

    await coordinator.triggerWipe({ reason: 'user_sign_out' });

    expect(events).toEqual([
      'credentials:user_sign_out',
      'storage-1:user_sign_out',
      'storage-2:user_sign_out',
      'cache:user_sign_out',
      'cleanup:user_sign_out',
      'root:user_sign_out',
    ]);
  });

  it('runs every participant and root callback even when participants throw, rethrowing single error directly and wrapping multiple errors in AggregateError', async () => {
    const events: string[] = [];
    const coordinator = createTerminalWipeCoordinator({
      onTerminalWipe: async () => {
        events.push('root');
      },
    });

    coordinator.registerParticipant(
      'creds',
      async () => {
        events.push('creds');
      },
      { stage: 'credentials' },
    );
    const unregStorage = coordinator.registerParticipant(
      'storage',
      async () => {
        events.push('storage');
        throw new Error('storage boom');
      },
      { stage: 'storage' },
    );
    coordinator.registerParticipant(
      'cache',
      async () => {
        events.push('cache');
      },
      { stage: 'cache' },
    );

    await expect(coordinator.triggerWipe({ reason: 'auth_revoked' })).rejects.toThrow(
      'storage boom',
    );
    expect(events).toEqual(['creds', 'storage', 'cache', 'root']);

    events.length = 0;
    coordinator.registerParticipant(
      'cleanup',
      async () => {
        events.push('cleanup');
        throw new Error('cleanup boom');
      },
      { stage: 'cleanup' },
    );

    await expect(coordinator.triggerWipe({ reason: 'auth_revoked' })).rejects.toBeInstanceOf(
      AggregateError,
    );
    expect(events).toEqual(['creds', 'storage', 'cache', 'cleanup', 'root']);
    unregStorage();
  });

  it('coalesces concurrent triggers into one active pass while recording unique coalescedReasons, and allows subsequent wipes after settling', async () => {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const observedAtRoot: TerminalWipeEvent[] = [];
    const coordinator = createTerminalWipeCoordinator({
      onTerminalWipe: async (event) => {
        observedAtRoot.push(event);
      },
    });

    let calls = 0;
    coordinator.registerParticipant(
      'creds',
      async () => {
        calls += 1;
        if (calls === 1) {
          markStarted();
          await gate;
        }
      },
      { stage: 'credentials' },
    );

    const p1 = coordinator.triggerWipe({ reason: 'refresh_rejected' });
    await started;
    const p2 = coordinator.triggerWipe({ reason: 'auth_revoked' });
    const p3 = coordinator.triggerWipe({ reason: 'auth_revoked' });
    expect(p2).toBe(p1);
    expect(p3).toBe(p1);

    release();
    await Promise.all([p1, p2, p3]);

    expect(calls).toBe(1);
    expect(observedAtRoot).toHaveLength(1);
    expect(observedAtRoot[0]?.coalescedReasons).toEqual(['refresh_rejected', 'auth_revoked']);

    // A subsequent wipe after settlement runs a fresh pass.
    await coordinator.triggerWipe({ reason: 'user_sign_out' });
    expect(calls).toBe(2);
    expect(observedAtRoot).toHaveLength(2);
    expect(observedAtRoot[1]?.coalescedReasons).toEqual(['user_sign_out']);
  });

  it('guards unregister against removing a re-registered participant with the same id and supports updating root callback via setOnTerminalWipe', async () => {
    const events: string[] = [];
    const coordinator = createTerminalWipeCoordinator({
      onTerminalWipe: async () => {
        events.push('root-v1');
      },
    });

    const unregFirst = coordinator.registerParticipant('p', async () => {
      events.push('first');
    });
    const unregSecond = coordinator.registerParticipant('p', async () => {
      events.push('second');
    });

    // Stale unregister from the replaced callback must NOT remove the newer registration.
    unregFirst();
    coordinator.setOnTerminalWipe(async () => {
      events.push('root-v2');
    });

    await coordinator.triggerWipe({ reason: 'user_sign_out' });
    expect(events).toEqual(['second', 'root-v2']);

    events.length = 0;
    unregSecond();
    coordinator.setOnTerminalWipe(undefined);

    await coordinator.triggerWipe({ reason: 'user_sign_out' });
    expect(events).toEqual([]);
  });
});
