import { afterEach, describe, expect, it, vi } from 'vitest';
import { startEventStream } from './events';

afterEach(() => vi.useRealTimers());

describe('workspace event connection', () => {
  it('backs off, resets after reopening, and stops retrying on cleanup', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const opened = vi.fn();
    const status = vi.fn();
    const ended = vi.fn();
    const event = vi.fn();
    const connect = vi.fn<Parameters<typeof startEventStream>[0]>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'))
      .mockImplementationOnce(async ({ onOpen }) => {
        onOpen();
        await new Promise((resolve) => setTimeout(resolve, 30_000));
      })
      .mockRejectedValue(new Error('offline'));
    const stop = startEventStream(connect, { opened, status, ended, event });
    await vi.advanceTimersByTimeAsync(999);
    expect(connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(opened).toHaveBeenCalledWith(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(status.mock.calls.map(([state]) => state)).toEqual(['reconnecting', 'connected', 'reconnecting']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(connect).toHaveBeenCalledTimes(4);
    stop();
    await vi.runAllTimersAsync();
    expect(connect).toHaveBeenCalledTimes(4);
  });

  it('continues backing off if streams open and drop immediately', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const connect = vi.fn<Parameters<typeof startEventStream>[0]>()
      .mockImplementation(async ({ onOpen }) => { onOpen(); });
    const stop = startEventStream(connect, { opened: vi.fn(), status: vi.fn(), ended: vi.fn(), event: vi.fn() });
    await vi.advanceTimersByTimeAsync(1000);
    expect(connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(3);
    stop();
  });

  it('sends the last change ID on reconnect and stops on expired authentication', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const ended = vi.fn();
    const connect = vi.fn<Parameters<typeof startEventStream>[0]>()
      .mockImplementationOnce(async ({ onOpen, onEvent }) => {
        onOpen();
        onEvent({ id: '9007199254740999', event: 'item.changed', data: '{}' });
      })
      .mockImplementationOnce(async ({ onOpen, onEvent }) => {
        onOpen();
        onEvent({ event: 'auth.expired', data: '{}' });
      });
    const stop = startEventStream(connect, { opened: vi.fn(), status: vi.fn(), ended, event: vi.fn() });
    await vi.advanceTimersByTimeAsync(1000);
    expect(connect.mock.calls[1]?.[0].lastEventID).toBe('9007199254740999');
    expect(ended).toHaveBeenCalledOnce();
    await vi.runAllTimersAsync();
    expect(connect).toHaveBeenCalledTimes(2);
    stop();
  });
});
