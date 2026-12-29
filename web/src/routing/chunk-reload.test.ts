import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHUNK_RELOAD_STORAGE_KEY,
  ChunkLoadError,
  clearChunkReloadGuard,
  DEFAULT_CHUNK_RELOAD_COOLDOWN_MS,
  handleVitePreloadError,
  installChunkReloadHandler,
  isChunkLoadError,
  isChunkReloadInFlight,
  tryChunkReload,
  wrapChunkLoadError,
} from './chunk-reload';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

afterEach(() => {
  clearChunkReloadGuard(null);
  vi.useRealTimers();
});

describe('isChunkLoadError', () => {
  it('detects dynamic import and Vite CSS preload failures across browsers', () => {
    expect(
      isChunkLoadError(
        new TypeError(
          'Failed to fetch dynamically imported module: https://outpost.local/assets/agenda-abc.js',
        ),
      ),
    ).toBe(true);
    expect(
      isChunkLoadError(
        new TypeError(
          'error loading dynamically imported module: https://outpost.local/assets/agenda-abc.js',
        ),
      ),
    ).toBe(true);
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/calendar-abc.css'))).toBe(
      true,
    );
    expect(isChunkLoadError(new Error('Loading chunk 42 failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('Loading CSS chunk mail failed.'))).toBe(true);
    expect(isChunkLoadError(new ChunkLoadError(new Error('404')))).toBe(true);
    expect(isChunkLoadError(Object.assign(new Error('gone'), { name: 'ChunkLoadError' }))).toBe(
      true,
    );
    expect(
      isChunkLoadError(
        new Error('Wrapper', {
          cause: new TypeError('Failed to fetch dynamically imported module: /x.js'),
        }),
      ),
    ).toBe(true);
  });

  it('ignores non-chunk application errors', () => {
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
    expect(isChunkLoadError(new Error('Network request failed'))).toBe(false);
    expect(
      isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'id')")),
    ).toBe(false);
    expect(isChunkLoadError(new Error('Could not sign out. Try again.'))).toBe(false);
  });

  it('wraps chunk errors without altering unrelated errors', () => {
    const raw = new TypeError(
      'Failed to fetch dynamically imported module: https://outpost.local/assets/a.js',
    );
    const wrapped = wrapChunkLoadError(raw);
    expect(wrapped).toBeInstanceOf(ChunkLoadError);
    expect(
      (wrapped as Error).message.startsWith('Failed to fetch dynamically imported module'),
    ).toBe(false);
    expect(isChunkLoadError(wrapped)).toBe(true);
    expect(wrapChunkLoadError(wrapped)).toBe(wrapped);

    const other = new Error('Server 500');
    expect(wrapChunkLoadError(other)).toBe(other);
  });
});

describe('tryChunkReload', () => {
  it('reloads once on first stale-chunk failure and stops on immediate repeat failure', () => {
    const storage = createMemoryStorage();
    const reload = vi.fn();
    let clock = 1_000_000;

    expect(
      tryChunkReload({
        storage,
        reload,
        now: () => clock,
        isOnline: () => true,
        isBlocked: () => false,
      }),
    ).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe(String(clock));
    expect(isChunkReloadInFlight()).toBe(true);

    // Immediate repeat failure after reload does not loop.
    clock += 1_500;
    expect(
      tryChunkReload({
        storage,
        reload,
        now: () => clock,
        isOnline: () => true,
        isBlocked: () => false,
      }),
    ).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('allows a subsequent reload after the cooldown window passes (e.g. a second upgrade later)', () => {
    const storage = createMemoryStorage();
    const reload = vi.fn();
    let clock = 1_000_000;

    expect(
      tryChunkReload({
        storage,
        reload,
        now: () => clock,
        isOnline: () => true,
        isBlocked: () => false,
      }),
    ).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    clock += DEFAULT_CHUNK_RELOAD_COOLDOWN_MS;
    expect(
      tryChunkReload({
        storage,
        reload,
        now: () => clock,
        isOnline: () => true,
        isBlocked: () => false,
      }),
    ).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('allows reload again after clearChunkReloadGuard is called', () => {
    const storage = createMemoryStorage();
    const reload = vi.fn();
    const clock = 1_000_000;

    expect(
      tryChunkReload({
        storage,
        reload,
        now: () => clock,
        isOnline: () => true,
        isBlocked: () => false,
      }),
    ).toBe(true);
    clearChunkReloadGuard(storage);
    expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBeNull();
    expect(isChunkReloadInFlight()).toBe(false);

    expect(
      tryChunkReload({
        storage,
        reload,
        now: () => clock + 100,
        isOnline: () => true,
        isBlocked: () => false,
      }),
    ).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('never reloads when offline, blocked by unload guard, or during speculative hover preload', () => {
    const storage = createMemoryStorage();
    const reload = vi.fn();

    expect(
      tryChunkReload({
        storage,
        reload,
        now: () => 1_000,
        isOnline: () => false,
        isBlocked: () => false,
      }),
    ).toBe(false);
    expect(
      tryChunkReload({
        storage,
        reload,
        now: () => 1_000,
        isOnline: () => true,
        isBlocked: () => true,
      }),
    ).toBe(false);
    expect(
      tryChunkReload({
        storage,
        reload,
        now: () => 1_000,
        isOnline: () => true,
        isBlocked: () => false,
        isSpeculative: () => true,
      }),
    ).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBeNull();
  });

  it('resets reloadInFlight if the browser stays on the page after a reload attempt', () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const reload = vi.fn();

    expect(
      tryChunkReload({
        storage,
        reload,
        now: () => 1_000,
        isOnline: () => true,
        isBlocked: () => false,
      }),
    ).toBe(true);
    expect(isChunkReloadInFlight()).toBe(true);

    vi.advanceTimersByTime(5_000);
    expect(isChunkReloadInFlight()).toBe(false);
  });

  it('fails safe without reloading when sessionStorage is unavailable or throws', () => {
    const reload = vi.fn();
    expect(
      tryChunkReload({ storage: null, reload, isOnline: () => true, isBlocked: () => false }),
    ).toBe(false);
    expect(reload).not.toHaveBeenCalled();

    const brokenStorage = {
      ...createMemoryStorage(),
      getItem: () => {
        throw new DOMException('Blocked', 'SecurityError');
      },
      setItem: () => {
        throw new DOMException('Blocked', 'SecurityError');
      },
    } as Storage;
    expect(
      tryChunkReload({
        storage: brokenStorage,
        reload,
        isOnline: () => true,
        isBlocked: () => false,
      }),
    ).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('vite:preloadError handler', () => {
  it('prevents secondary preload errors while a reload is in flight, then lets repeat post-reload failures surface', () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const reload = vi.fn();
    let clock = 50_000;

    const first = new Event('vite:preloadError', { cancelable: true });
    expect(
      handleVitePreloadError(first, {
        storage,
        reload,
        now: () => clock,
        isOnline: () => true,
        isBlocked: () => false,
      }),
    ).toBe(true);
    expect(first.defaultPrevented).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    // Secondary preload error for another dependency of the same chunk while unloading.
    const secondary = new Event('vite:preloadError', { cancelable: true });
    expect(
      handleVitePreloadError(secondary, {
        storage,
        reload,
        now: () => clock + 10,
        isOnline: () => true,
        isBlocked: () => false,
      }),
    ).toBe(true);
    expect(secondary.defaultPrevented).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    // Simulate fresh runtime after reload (reloadInFlight cleared, sessionStorage still in cooldown).
    vi.advanceTimersByTime(5_000);
    clock += 500;
    const afterReload = new Event('vite:preloadError', { cancelable: true });
    expect(
      handleVitePreloadError(afterReload, {
        storage,
        reload,
        now: () => clock,
        isOnline: () => true,
        isBlocked: () => false,
      }),
    ).toBe(false);
    expect(afterReload.defaultPrevented).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('installs and uninstalls the window event listener cleanly', () => {
    const storage = createMemoryStorage();
    const reload = vi.fn();
    const target = new EventTarget();
    const uninstall = installChunkReloadHandler(target, {
      storage,
      reload,
      now: () => 1_000,
      isOnline: () => true,
      isBlocked: () => false,
    });

    const event = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    uninstall();
    clearChunkReloadGuard(storage);
    const afterUninstall = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(afterUninstall);
    expect(afterUninstall.defaultPrevented).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
